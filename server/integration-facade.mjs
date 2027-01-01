import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { resolveJobIdentity } from '../extension/shared/job-identity.js';
import { RESUME_TEMPLATES } from '../extension/shared/resume-templates.js';
import { listMasterResumes, loadIntegrationConfig } from './config.mjs';
import { listIntegrationTokens } from './companion-auth.mjs';
import { plainExperienceText } from './experience-library.mjs';
import { inspectResumePdf } from './pdf-extract.mjs';
import { createApplicationContextPrivacy, extractContactInfo, maskContactText } from './resume-privacy.mjs';
import { resumeItemId, resumeMasterId } from './resume-workspaces.mjs';
import { createIntegrationStore, integrationError } from './integration-store.mjs';
import { reviewFingerprint } from './review-store.mjs';

const TEMPLATE_IDS = new Set(['original', ...RESUME_TEMPLATES.map(({ id }) => id)]);
const RESUME_ID_RE = /^[a-f0-9]{64}$/;
const ALLOWED_TAILOR_FIELDS = new Set([
  'jobDescription', 'sourceUrl', 'companyName', 'jobTitle',
  'pageTarget', 'template', 'masterResume', 'resumeId',
  'reuseExisting', 'approvalMode', 'wait', 'idempotencyKey',
  'agentId', 'model', 'effort', 'fastMode',
]);
const POLICY_BLOCKED_FIELDS = new Set(['apiKey', 'apiBaseUrl', 'apiProvider', 'inferencePolicy']);
const MAX_JD_LENGTH = 50_000;
const WORKSPACE_BUSY_RETRY_MS = 80;
const WORKSPACE_BUSY_MAX_WAIT_MS = 120_000;

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function safeHttpUrl(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw integrationError('Provide a valid http(s) sourceUrl.', 'INVALID_REQUEST', 400);
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw integrationError('Provide a valid http(s) sourceUrl.', 'INVALID_REQUEST', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw integrationError('sourceUrl must use http or https.', 'INVALID_REQUEST', 400);
  }
  return parsed.href;
}

function publicApproval(entry) {
  if (!entry) return null;
  return {
    approvalId: entry.approvalId,
    runId: entry.integrationRunId,
    status: entry.status,
    targetResumeId: entry.targetResumeId || null,
    isInitialDraft: !entry.targetResumeId,
    companyName: entry.companyName,
    jobTitle: entry.jobTitle,
    sourceUrl: entry.sourceUrl || '',
    masterFilename: entry.masterFilename,
    template: entry.templateId || 'original',
    pageCount: entry.pageCount,
    pageTarget: entry.pageTarget,
    pdfSha256: entry.pdfSha256,
    pdfSizeBytes: entry.pdfSizeBytes,
    matchedKeywords: entry.matchedKeywords || [],
    missingKeywords: entry.missingKeywords || [],
    changeSummary: entry.changeSummary || [],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    previewPdfUrl: `/api/integration/approvals/${entry.approvalId}/pdf`,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || integrationError('Run cancelled.', 'RUN_CANCELLED', 499));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || integrationError('Run cancelled.', 'RUN_CANCELLED', 499));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForCompletion(promise, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readRegularFileNoFollow(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return null;
    const [dirReal, fileReal, lstat] = await Promise.all([
      fs.realpath(path.dirname(filePath)),
      fs.realpath(filePath),
      fs.lstat(filePath),
    ]);
    if (!lstat.isFile() || lstat.isSymbolicLink() ||
        path.join(dirReal, path.basename(filePath)) !== fileReal ||
        lstat.dev !== stat.dev || lstat.ino !== stat.ino) return null;
    const bytes = await handle.readFile();
    return { bytes, size: stat.size };
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function verifyPdfFile(pdfPath, { expectedSha256, maxPageTarget } = {}) {
  if (!pdfPath) return { ok: false, reason: 'PDF path missing.' };
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
    return { ok: false, reason: 'Committed revision has no valid PDF checksum.' };
  }
  const file = await readRegularFileNoFollow(pdfPath);
  if (!file || file.bytes.length === 0) return { ok: false, reason: 'PDF file is missing or empty.' };
  if (file.bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return { ok: false, reason: 'File is not a valid PDF document.' };
  }
  const actualSha256 = sha256Hex(file.bytes);
  if (actualSha256 !== expectedSha256) {
    return { ok: false, reason: 'PDF checksum does not match committed revision.' };
  }
  const inspected = await inspectResumePdf(file.bytes).catch(() => null);
  if (!Number.isSafeInteger(inspected?.pageCount) || inspected.pageCount < 1) {
    return { ok: false, reason: 'Could not verify PDF contents and page count.' };
  }
  if (Number.isSafeInteger(maxPageTarget) && inspected.pageCount > maxPageTarget) {
    return { ok: false, reason: `PDF exceeds page target (${inspected.pageCount} > ${maxPageTarget}).` };
  }
  return { ok: true, bytes: file.bytes, sha256: actualSha256, size: file.bytes.length, pageCount: inspected.pageCount };
}

function extractPlainResumeText(projectedLatex) {
  const body = /\\begin\s*\{\s*document\s*\}([\s\S]*?)\\end\s*\{\s*document\s*\}/.exec(projectedLatex)?.[1];
  if (!body) return '';
  return body
    .replace(/\\(?:begin|end)\s*\{[^}]*\}/g, ' ')
    .split(/\r?\n/)
    .map((line) => plainExperienceText(line))
    .filter(Boolean)
    .join('\n');
}

// Only sanitize the public copy. The original posting URL remains part of the
// archive and the request fingerprint, even when a job board adds private data.
function maskedSourceUrl(sourceUrl, mask) {
  if (!sourceUrl) return '';
  try {
    const url = new URL(sourceUrl);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.username = '';
    url.password = '';
    url.hash = '';
    const location = decodeURIComponent(url.origin + url.pathname);
    if (mask(location) !== location || /%[a-f\d]{2}/i.test(location)) return '';
    for (const [key, value] of [...url.searchParams]) {
      if (/email|phone|contact|name|address|candidate|token|password|secret/i.test(key) ||
          mask(key) !== key || mask(value) !== value || /%[a-f\d]{2}/i.test(key + value)) {
        url.searchParams.delete(key);
      }
    }
    return url.href;
  } catch {
    return '';
  }
}

function maskedJob(job, mask = maskContactText) {
  return {
    companyName: mask(job.companyName),
    jobTitle: mask(job.jobTitle),
    sourceUrl: maskedSourceUrl(job.sourceUrl, mask),
  };
}

function maskedRevisionText(metadata, mask = maskContactText) {
  const maskList = (values) => Array.isArray(values) ? values.map((value) => mask(value)) : [];
  return {
    matchedKeywords: maskList(metadata.matchedKeywords),
    missingKeywords: maskList(metadata.missingKeywords),
    changeSummary: maskList(metadata.changeSummary),
  };
}

export function createIntegrationFacade({ config, registry, service, experienceLibrary, libraryRoutes }) {
  const store = createIntegrationStore(config.dataDir, { recoverPublication });
  const queuesByWorkspace = new Map();
  const activeRunControllers = new Map();
  const runCompletions = new Map();

  function getPolicy() {
    return loadIntegrationConfig(config);
  }

  function assertEnabled(policy = getPolicy()) {
    if (!policy.enabled) {
      throw integrationError(
        'External integration API is disabled. Run "npm run integration:init" to enable it.',
        'INTEGRATION_DISABLED',
        403,
      );
    }
    return policy;
  }

  async function resolveWorkspaceAndMaster({ resumeId, masterResume }) {
    let targetItem = null;
    if (resumeId !== undefined && resumeId !== null && resumeId !== '') {
      if (typeof resumeId !== 'string' || !RESUME_ID_RE.test(resumeId)) {
        throw integrationError('Invalid resumeId.', 'INVALID_REQUEST', 400);
      }
      targetItem = await libraryRoutes.library.lookup(resumeId);
      if (!targetItem || targetItem.kind !== 'draft' || !targetItem.canLoad) {
        throw integrationError('Target draft resume is unavailable.', 'RESUME_NOT_FOUND', 404);
      }
    }
    const workspace = targetItem
      ? targetItem.workspace
      : await fs.realpath(config.resumeRepoDir).catch(() => path.resolve(config.resumeRepoDir));
    const availableMasters = listMasterResumes(workspace);
    if (!availableMasters.length) {
      throw integrationError('No master .tex resume is configured in the active workspace.', 'MASTER_NOT_CONFIGURED', 409);
    }
    const preferredMaster = masterResume || targetItem?.masterFilename || config.resumeMasterFilename || availableMasters[0].filename;
    const master = availableMasters.find(({ filename }) => filename === preferredMaster);
    if (!master) {
      throw integrationError(`Master resume "${preferredMaster}" was not found.`, 'MASTER_NOT_FOUND', 404);
    }
    const masterSource = await fs.readFile(master.path, 'utf8');
    const masterId = resumeMasterId(workspace, master.filename);
    const masterFingerprint = sha256Hex(masterSource);
    return { targetItem, workspace, master, masterId, masterFingerprint };
  }

  function allowedBackends(policy) {
    return policy.allowedAgentIds.filter((id) => {
      if (policy.inferencePolicy === 'local-only') return id === 'api';
      if (policy.inferencePolicy === 'cli-only') return id !== 'api';
      return policy.inferencePolicy === 'any';
    });
  }

  async function resolveBackend(policy, { requestedAgentId, model = policy.defaultModel, health } = {}) {
    const allowed = allowedBackends(policy);
    // Only the direct adapter can verify Ollama and the selected model on-device.
    const selected = requestedAgentId || policy.defaultAgentId ||
      (policy.inferencePolicy === 'local-only' ? 'api' : '');
    if (selected) {
      if (!allowed.includes(selected)) {
        throw integrationError('The requested backend is forbidden by the owner policy.', 'POLICY_FORBIDDEN', 403);
      }
      if (!registry.get(selected)) {
        throw integrationError('The selected backend is unavailable.', 'BACKEND_UNAVAILABLE', 503);
      }
      // Explicit submissions can still use a manually configured model on a
      // server without discovery. Health and automatic selection require proof.
      if (!health) return { agentId: selected };
    }
    const agents = health?.agents ?? await registry.checkAllStatuses({ agentIds: allowed });
    for (const agent of agents) {
      if (!agent.installed || !allowed.includes(agent.id) || (selected && agent.id !== selected)) continue;
      let available = agent.authenticated;
      if (agent.id === 'api') {
        const api = registry.get('api');
        if (policy.inferencePolicy === 'local-only') {
          if (!health?.inferenceRouting?.onDeviceVerified) continue;
          available = true;
        }
        if (api?.checkHeadlessAvailability) {
          available = await api.checkHeadlessAvailability({ model, inferencePolicy: policy.inferencePolicy });
        }
      }
      if (available) return { agentId: agent.id, available: true };
    }
    if (selected) return { agentId: selected, available: false };
    throw integrationError('No allowed headless AI backend is configured.', 'NO_HEADLESS_BACKEND_CONFIGURED', 503);
  }

  function validateTailorBody(body, policy, headerIdempotencyKey) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw integrationError('Send tailoring requests as a JSON object.', 'INVALID_REQUEST', 400);
    }
    for (const key of Object.keys(body)) {
      if (POLICY_BLOCKED_FIELDS.has(key)) {
        throw integrationError(
          `Field "${key}" cannot be overridden by external callers under owner policy.`,
          'POLICY_FORBIDDEN',
          403,
        );
      }
      if (!ALLOWED_TAILOR_FIELDS.has(key)) {
        throw integrationError(`Unsupported field "${key}" in /api/v1/tailor request.`, 'INVALID_REQUEST', 400);
      }
    }
    const jobDescription = typeof body.jobDescription === 'string' ? body.jobDescription.trim() : '';
    if (jobDescription.length < 30 || jobDescription.length > MAX_JD_LENGTH) {
      throw integrationError(
        `jobDescription must be between 30 and ${MAX_JD_LENGTH} characters.`,
        'INVALID_REQUEST',
        400,
      );
    }
    const sourceUrl = safeHttpUrl(body.sourceUrl);
    const companyName = typeof body.companyName === 'string' ? body.companyName.trim().slice(0, 180) : '';
    const jobTitle = typeof body.jobTitle === 'string' ? body.jobTitle.trim().slice(0, 180) : '';
    const template = body.template === undefined || body.template === null || body.template === ''
      ? 'original' : String(body.template).trim();
    if (!TEMPLATE_IDS.has(template)) {
      throw integrationError(`Unknown template "${template}".`, 'INVALID_REQUEST', 400);
    }
    const pageTarget = body.pageTarget === undefined || body.pageTarget === null
      ? policy.defaultPageTarget : Number(body.pageTarget);
    if (!Number.isSafeInteger(pageTarget) || pageTarget < 1 || pageTarget > policy.maxPageTarget) {
      throw integrationError(
        `pageTarget must be an integer between 1 and ${policy.maxPageTarget}.`,
        'INVALID_REQUEST',
        400,
      );
    }
    const approvalMode = body.approvalMode === undefined || body.approvalMode === null || body.approvalMode === ''
      ? policy.defaultApprovalMode : String(body.approvalMode).trim();
    if (!['review_required', 'auto'].includes(approvalMode)) {
      throw integrationError('approvalMode must be "review_required" or "auto".', 'INVALID_REQUEST', 400);
    }
    if (approvalMode === 'auto' && !policy.allowUnattendedAuto) {
      throw integrationError(
        'Unattended "auto" approval mode is disabled by the owner policy.',
        'UNATTENDED_AUTO_FORBIDDEN',
        403,
      );
    }
    const reuseExisting = body.reuseExisting === undefined ? true : Boolean(body.reuseExisting);
    const wait = Boolean(body.wait);
    const fastMode = body.fastMode === undefined ? true : Boolean(body.fastMode);
    const idempotencyKeyRaw = headerIdempotencyKey || body.idempotencyKey || '';
    const idempotencyKey = typeof idempotencyKeyRaw === 'string' ? idempotencyKeyRaw.trim() : '';
    if (idempotencyKey && (idempotencyKey.length < 4 || idempotencyKey.length > 128 || /[\u0000-\u001f\u007f]/.test(idempotencyKey))) {
      throw integrationError('Invalid Idempotency-Key.', 'INVALID_REQUEST', 400);
    }
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 120) : policy.defaultModel;
    const effort = typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim().slice(0, 40) : policy.defaultEffort;
    const requestedAgentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : '';
    const masterResume = typeof body.masterResume === 'string' && body.masterResume.trim() ? body.masterResume.trim() : '';
    const resumeId = typeof body.resumeId === 'string' && body.resumeId.trim() ? body.resumeId.trim() : '';

    return {
      jobDescription,
      sourceUrl,
      companyName,
      jobTitle,
      template,
      pageTarget,
      approvalMode,
      reuseExisting,
      wait,
      fastMode,
      idempotencyKey,
      model,
      effort,
      requestedAgentId,
      masterResume,
      resumeId,
    };
  }

  function computeCacheFingerprint({
    jobDescription, companyName, jobTitle, sourceUrl,
    masterId, masterFingerprint, template, pageTarget,
    agentId, model, effort, fastMode, targetResumeId, inferencePolicy,
  }) {
    // Generation treats supplied identity fields as manual overrides. Preserve
    // them exactly, including the distinction between omitted and explicit.
    return sha256Hex(JSON.stringify({
      v: 2,
      jdHash: sha256Hex(jobDescription),
      companyName,
      jobTitle,
      sourceUrl: sourceUrl || '',
      masterId,
      masterFingerprint,
      targetResumeId: targetResumeId || null,
      template: template || 'original',
      pageTarget,
      agentId,
      inferencePolicy,
      model: model || '',
      effort: effort || '',
      fastMode: Boolean(fastMode),
    }));
  }

  function formatArtifactForCaller(artifact, scopes) {
    if (!artifact) return null;
    const canPdf = scopes.has('pdf:read');
    const canContext = scopes.has('context:read');
    return {
      resumeId: artifact.resumeId,
      version: artifact.version,
      ...maskedJob(artifact),
      pageCount: artifact.pageCount,
      pageTarget: artifact.pageTarget,
      approvalProvenance: artifact.approvalProvenance,
      ...maskedRevisionText(artifact),
      ...(canPdf && {
        pdfPath: artifact.pdfPath,
        pdfFilename: artifact.pdfFilename,
        pdfSha256: artifact.pdfSha256,
        pdfSizeBytes: artifact.pdfSizeBytes,
        pdfUrl: `/api/v1/resumes/${artifact.resumeId}/versions/${artifact.version}/pdf`,
      }),
      ...(canContext && {
        contextUrl: `/api/v1/resumes/${artifact.resumeId}/versions/${artifact.version}/context`,
      }),
    };
  }

  function formatRunForCaller(run, scopes) {
    return {
      runId: run.runId,
      state: run.state,
      cached: Boolean(run.cached),
      approvalMode: run.approvalMode,
      ...(run.approvalId && run.state === 'needs_review' && { approvalId: run.approvalId }),
      ...(run.queuePosition !== undefined && run.state === 'queued' && { queuePosition: run.queuePosition }),
      job: run.job ? maskedJob(run.job) : null,
      stage: run.stage ? { ...run.stage, message: maskContactText(run.stage.message) } : null,
      artifact: run.state === 'ready' ? formatArtifactForCaller(run.artifact, scopes) : null,
      error: run.error ? { ...run.error, message: maskContactText(run.error.message) } : null,
      ...(run.rejectionReason && { rejectionReason: maskContactText(run.rejectionReason) }),
      ...(run.supersededByRunId && { supersededByRunId: run.supersededByRunId }),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.completedAt && { completedAt: run.completedAt }),
      statusUrl: `/api/v1/runs/${run.runId}`,
    };
  }

  async function findCommittedRevisionByRunId(runId, approval) {
    const { items } = await libraryRoutes.library.list();
    for (const entry of items) {
      if (entry.kind !== 'draft' || (approval?.targetResumeId && entry.id !== approval.targetResumeId)) continue;
      const item = await libraryRoutes.library.lookup(entry.id);
      if (!item || (approval && item.workspace !== approval.workspace)) continue;
      const tailor = await libraryRoutes.scopedService(item.workspace);
      const details = await tailor.getTailoredDetails(item.folderSlug);
      const matched = details?.revisions?.find((rev) => rev.integrationRunId === runId &&
        (!approval || rev.candidateId === approval.approvalId));
      if (!matched) continue;
      const snapshot = await tailor.readRevisionSnapshot(item.folderSlug, matched.version);
      if (!snapshot?.pdfPath || (approval && (snapshot.metadata.pdfSha256 !== approval.pdfSha256 ||
          snapshot.metadata.approvalProvenance !== 'owner_approved'))) {
        throw integrationError('Committed revision does not match this approval.', 'ARTIFACT_INTEGRITY_FAILED', 500);
      }
      const verified = await verifyPdfFile(snapshot.pdfPath, {
        expectedSha256: snapshot.metadata.pdfSha256,
        maxPageTarget: snapshot.metadata.pageTarget,
      });
      if (!verified.ok) throw integrationError(verified.reason, 'ARTIFACT_INTEGRITY_FAILED', 500);
      return {
        resumeId: item.id,
        version: snapshot.version,
        folderSlug: item.folderSlug,
        companyName: snapshot.metadata.companyName || details.companyName,
        jobTitle: snapshot.metadata.jobTitle || details.jobTitle,
        sourceUrl: snapshot.metadata.sourceUrl || details.sourceUrl || '',
        pdfPath: snapshot.pdfPath,
        pdfFilename: snapshot.metadata.pdfFilename || details.pdfFilename,
        pdfSha256: verified.sha256,
        pdfSizeBytes: verified.size,
        pageCount: verified.pageCount,
        pageTarget: snapshot.metadata.pageTarget ?? details.pageTarget ?? 1,
        approvalProvenance: snapshot.metadata.approvalProvenance,
        matchedKeywords: snapshot.metadata.matchedKeywords || [],
        missingKeywords: snapshot.metadata.missingKeywords || [],
        changeSummary: snapshot.metadata.changeSummary || [],
      };
    }
    return null;
  }

  async function recoverPublication(approval) {
    // Publication commits the revision before the approval receipt is durable.
    // Never infer approval from a draft's current PDF or from its slug.
    const artifact = await findCommittedRevisionByRunId(approval.integrationRunId, approval);
    return artifact
      ? { ...approval, status: 'approved', approvedAt: new Date().toISOString(), committedArtifact: artifact }
      : { ...approval, publicationStarted: false };
  }

  async function recoverRunState(run) {
    if (!run) return null;
    if (activeRunControllers.has(run.runId)) return run;

    if (run.state === 'needs_review' && run.approvalId) {
      const approval = await store.readApproval(run.approvalId);
      if (approval && approval.integrationRunId !== run.runId) {
        throw integrationError('Approval belongs to a different run.', 'APPROVAL_CORRUPTED', 500);
      }
      if (approval?.status === 'approved' && approval.committedArtifact) {
        return store.updateRun(run.runId, (current) => ({
          ...current,
          state: 'ready',
          artifact: approval.committedArtifact,
          completedAt: approval.approvedAt || new Date().toISOString(),
          stage: { step: 'done', progress: 100, message: 'Approved by owner.' },
        }));
      }
      if (approval?.status === 'rejected') {
        return store.updateRun(run.runId, (current) => ({
          ...current,
          state: 'rejected',
          rejectionReason: approval.rejectionReason || null,
          completedAt: approval.rejectedAt || new Date().toISOString(),
        }));
      }
      if (approval?.status === 'superseded') {
        return store.updateRun(run.runId, (current) => ({
          ...current,
          state: 'superseded',
          supersededByRunId: approval.supersededByRunId || null,
          completedAt: approval.supersededAt || new Date().toISOString(),
        }));
      }
      if (!approval) {
        const recovered = await findCommittedRevisionByRunId(run.runId);
        if (recovered) {
          return store.updateRun(run.runId, (current) => ({
            ...current,
            state: 'ready',
            artifact: recovered,
            completedAt: new Date().toISOString(),
          }));
        }
        return store.updateRun(run.runId, (current) => ({
          ...current,
          state: 'failed',
          error: { code: 'APPROVAL_NOT_FOUND', message: 'Pending approval record is missing after restart.' },
          completedAt: new Date().toISOString(),
        }));
      }
      store.verifyApprovalPayload(approval);
      return run;
    }

    if (run.state === 'queued' || run.state === 'running') {
      const committed = await findCommittedRevisionByRunId(run.runId);
      if (committed) {
        return store.updateRun(run.runId, (current) => ({
          ...current,
          state: 'ready',
          artifact: committed,
          completedAt: new Date().toISOString(),
        }));
      }
      const pendingApprovals = await store.listApprovals({ status: 'pending' });
      const matchingApproval = pendingApprovals.find((entry) => entry.integrationRunId === run.runId);
      if (matchingApproval) {
        return store.updateRun(run.runId, (current) => ({
          ...current,
          state: 'needs_review',
          approvalId: matchingApproval.approvalId,
        }));
      }
      return store.updateRun(run.runId, (current) => ({
        ...current,
        state: 'interrupted',
        error: { code: 'RUN_INTERRUPTED', message: 'Companion restarted before the run completed.' },
        completedAt: new Date().toISOString(),
      }));
    }

    return run;
  }

  async function tryReuseCached({ cacheFingerprint, approvalMode, pageTarget }) {
    // The cache is a derived index. An unreadable index is a cache miss.
    const entries = await store.listCacheEntries(cacheFingerprint).catch(() => []);
    const requireOwnerApproved = approvalMode === 'review_required';
    for (const entry of entries) {
      if (requireOwnerApproved && entry.approvalProvenance !== 'owner_approved') continue;
      const verified = await verifyPdfFile(entry.pdfPath, {
        expectedSha256: entry.pdfSha256,
        maxPageTarget: pageTarget,
      });
      if (!verified.ok) continue;
      return {
        ...entry,
        pdfSha256: verified.sha256,
        pdfSizeBytes: verified.size,
      };
    }
    return null;
  }

  async function runWithWorkspaceLockRetry(resumeId, signal, task) {
    const deadline = Date.now() + WORKSPACE_BUSY_MAX_WAIT_MS;
    while (true) {
      signal?.throwIfAborted();
      try {
        return await libraryRoutes.inWorkspace(resumeId, task);
      } catch (error) {
        if (error?.code === 'WORKSPACE_BUSY' && Date.now() < deadline) {
          await sleep(WORKSPACE_BUSY_RETRY_MS, signal);
          continue;
        }
        throw error;
      }
    }
  }

  function queueStats() {
    let active = 0;
    let queued = 0;
    for (const state of queuesByWorkspace.values()) {
      if (state.running) active += 1;
      queued += state.items.length;
    }
    return { active, queued };
  }

  function workspaceQueue(workspace) {
    let state = queuesByWorkspace.get(workspace);
    if (!state) {
      state = { running: false, reserved: 0, items: [] };
      queuesByWorkspace.set(workspace, state);
    }
    return state;
  }

  async function drainWorkspaceQueue(workspace) {
    const state = workspaceQueue(workspace);
    if (state.running) return;
    state.running = true;
    try {
      while (state.items.length > 0) {
        const next = state.items.shift();
        for (let i = 0; i < state.items.length; i += 1) {
          const queuedItem = state.items[i];
          await store.updateRun(queuedItem.runId, (current) => (
            current.state === 'queued' ? { ...current, queuePosition: i + 1 } : current
          ));
        }
        if (next.controller.signal.aborted) {
          next.resolve();
          continue;
        }
        await next.execute();
        next.resolve();
      }
    } finally {
      state.running = false;
      if (state.items.length === 0 && state.reserved === 0) queuesByWorkspace.delete(workspace);
    }
  }

  async function executeTailorRun({
    runId, tokenId, policy, parsed, workspace, targetItem, master, masterId, masterFingerprint,
    agentId, cacheFingerprint, signal,
  }) {
    await store.updateRun(runId, (current) => ({
      ...current,
      state: 'running',
      queuePosition: undefined,
      startedAt: new Date().toISOString(),
      stage: { step: 'prepare', progress: 5, message: 'Starting tailoring run.' },
    }));

    try {
      await runWithWorkspaceLockRetry(targetItem?.id || '', signal, async (lockedItem, lockedWorkspace) => {
        if (lockedWorkspace !== workspace || (targetItem && (!lockedItem?.canLoad ||
            lockedItem.id !== targetItem.id || lockedItem.masterFilename !== targetItem.masterFilename))) {
          throw integrationError('The selected workspace or draft changed while queued.', 'RESUME_VERSION_CONFLICT', 409);
        }
        // Recheck at inference, repairs, staging and publication. An accepted request
        // can outlive its token, policy or selected master while waiting for the lock.
        const checkRun = async () => {
          signal.throwIfAborted();
          const currentMaster = await readRegularFileNoFollow(master.path);
          if (!currentMaster || sha256Hex(currentMaster.bytes) !== masterFingerprint) {
            throw integrationError('Master resume changed during this run.', 'RESUME_VERSION_CONFLICT', 409);
          }
          const current = assertEnabled();
          const token = listIntegrationTokens({ dataDir: config.dataDir }).find((entry) => entry.id === tokenId);
          if (!token?.active || !token.scopes.includes('tailor:write')) {
            throw integrationError('The integration token is no longer authorized.', 'INTEGRATION_AUTH_REQUIRED', 401);
          }
          if (parsed.approvalMode === 'auto' && !current.allowUnattendedAuto) {
            throw integrationError('Owner approval is now required.', 'UNATTENDED_AUTO_FORBIDDEN', 403);
          }
          if (current.inferencePolicy !== policy.inferencePolicy || !allowedBackends(current).includes(agentId) ||
              parsed.pageTarget > current.maxPageTarget) {
            throw integrationError('This request no longer meets the owner policy.', 'POLICY_FORBIDDEN', 403);
          }
        };
        const tailor = await libraryRoutes.scopedService(lockedWorkspace);
        const emit = (eventName, payload) => {
          if (eventName !== 'stage') return;
          void store.updateRun(runId, (current) => (
            current.state === 'running'
              ? { ...current, stage: { step: payload.step, progress: payload.progress, message: payload.message } }
              : current
          )).catch(() => {});
        };

        const tailorInput = {
          jobDescription: parsed.jobDescription,
          sourceUrl: parsed.sourceUrl,
          companyName: parsed.companyName,
          jobTitle: parsed.jobTitle,
          companyManual: Boolean(parsed.companyName),
          jobTitleManual: Boolean(parsed.jobTitle),
          masterResume: master.filename,
          pageTarget: parsed.pageTarget,
          template: parsed.template,
          fastMode: parsed.fastMode,
          agentId,
          ...(policy.inferencePolicy === 'local-only' && { apiProvider: 'local', inferencePolicy: 'local-only' }),
          model: parsed.model,
          effort: parsed.effort,
          runId,
        };

        const integrationMeta = {
          masterId,
          masterFingerprint,
          templateId: parsed.template,
          cacheFingerprint,
          approvalProvenance: parsed.approvalMode === 'auto' ? 'unattended_auto' : 'owner_approved',
          integrationRunId: runId,
        };
        const options = { signal, emit, durable: true, untrustedCaller: true, integrationMeta, checkRun };

        if (parsed.approvalMode === 'review_required') {
          let baseVersion = null;
          let baseFingerprint = null;
          if (lockedItem?.kind === 'draft') {
            const existingDetails = await tailor.getTailoredDetails(lockedItem.folderSlug);
            const activeTexAsset = lockedItem.files.tex;
            if (!existingDetails || !activeTexAsset) {
              throw integrationError('Target draft cannot be staged for review.', 'RESUME_NOT_FOUND', 404);
            }
            const baseBytes = await fs.readFile(activeTexAsset.path);
            baseVersion = existingDetails.activeVersion;
            baseFingerprint = reviewFingerprint(baseVersion, baseBytes);
          }

          await tailor.runTailorJob(tailorInput, {
            ...options,
            stageInitial: async (staged) => {
              const verifiedPdf = await inspectResumePdf(staged.pdfBytes);
              if (verifiedPdf.pageCount > parsed.pageTarget) {
                throw integrationError(
                  `Rendered PDF exceeded page target (${verifiedPdf.pageCount} > ${parsed.pageTarget}).`,
                  'PAGE_TARGET_EXCEEDED',
                  422,
                );
              }
              await checkRun();
              const approval = await store.saveApproval({
                ...staged,
                workspace: lockedWorkspace,
                targetResumeId: lockedItem?.id || null,
                targetFolderSlug: lockedItem?.folderSlug || null,
                baseVersion,
                baseFingerprint,
              });
              await store.supersedeMatchingPendingApprovals({
                workspace: lockedWorkspace,
                targetResumeId: lockedItem?.id || null,
                cacheFingerprint,
                replacedByRunId: runId,
                excludeApprovalId: approval.approvalId,
              });
              await store.updateRun(runId, (current) => ({
                ...current,
                state: 'needs_review',
                approvalId: approval.approvalId,
                job: {
                  companyName: staged.companyName,
                  jobTitle: staged.jobTitle,
                  sourceUrl: staged.sourceUrl || '',
                },
                stage: { step: 'review', progress: 100, message: 'Awaiting owner approval.' },
              }));
              return approval;
            },
          });
          return;
        }

        let committed;
        if (lockedItem?.kind === 'draft') {
          const existingDetails = await tailor.getTailoredDetails(lockedItem.folderSlug);
          const activeTexAsset = lockedItem.files.tex;
          if (!existingDetails || !activeTexAsset) {
            throw integrationError('Target draft cannot be updated.', 'RESUME_NOT_FOUND', 404);
          }
          const baseBytes = await fs.readFile(activeTexAsset.path);
          const base = { version: existingDetails.activeVersion, bytes: baseBytes };
          committed = await tailor.runTailorJob(tailorInput, {
            ...options,
            stageInitial: async (staged) => tailor.saveManualRevision({
              folderSlug: lockedItem.folderSlug,
              masterFilename: master.filename,
              checkExperience: checkRun,
              base,
              rendered: {
                latex: staged.latex,
                pdf: staged.pdfBytes,
                logSummary: { pageCount: staged.pageCount, overfullHboxCount: staged.overfullHboxCount },
                experience: staged.experience,
                changeSummary: staged.changeSummary,
              },
              pageTarget: parsed.pageTarget,
              mode: 'regenerate',
              retainedReview: {
                runId,
                jobDescription: staged.jobDescription,
                sourceUrl: staged.sourceUrl,
                companyName: staged.companyName,
                jobTitle: staged.jobTitle,
                matchedKeywords: staged.matchedKeywords,
                missingKeywords: staged.missingKeywords,
                masterId,
                masterFingerprint,
                templateId: parsed.template,
                cacheFingerprint,
                approvalProvenance: 'unattended_auto',
                integrationRunId: runId,
              },
            }),
          });
        } else {
          committed = await tailor.runTailorJob(tailorInput, options);
        }

        const snapshot = await tailor.readRevisionSnapshot(committed.folderSlug, committed.activeVersion);
        const verified = await verifyPdfFile(snapshot?.pdfPath, {
          expectedSha256: snapshot?.metadata?.pdfSha256 || committed.pdfSha256,
          maxPageTarget: parsed.pageTarget,
        });
        if (!verified.ok) {
          throw integrationError(verified.reason, 'ARTIFACT_VERIFICATION_FAILED', 500);
        }

        const finalResumeId = resumeItemId('draft', lockedWorkspace, committed.folderSlug);
        const artifact = {
          resumeId: finalResumeId,
          version: committed.activeVersion,
          folderSlug: committed.folderSlug,
          companyName: committed.companyName,
          jobTitle: committed.jobTitle,
          sourceUrl: committed.sourceUrl || '',
          pdfPath: snapshot.pdfPath,
          pdfFilename: committed.pdfFilename,
          pdfSha256: verified.sha256,
          pdfSizeBytes: verified.size,
          pageCount: committed.pageCount,
          pageTarget: committed.pageTarget,
          approvalProvenance: 'unattended_auto',
          matchedKeywords: committed.matchedKeywords || [],
          missingKeywords: committed.missingKeywords || [],
          changeSummary: committed.changeSummary || [],
        };
        await store.supersedeMatchingPendingApprovals({
          workspace: lockedWorkspace,
          targetResumeId: lockedItem?.id || null,
          cacheFingerprint,
          replacedByRunId: runId,
        });
        await store.updateRun(runId, (current) => ({
          ...current,
          state: 'ready',
          artifact,
          job: {
            companyName: artifact.companyName,
            jobTitle: artifact.jobTitle,
            sourceUrl: artifact.sourceUrl,
          },
          stage: { step: 'done', progress: 100, message: 'Tailored resume ready.' },
          completedAt: new Date().toISOString(),
        }));
        await store.recordCacheEntry(cacheFingerprint, {
          ...artifact,
          workspace: lockedWorkspace,
          masterId,
          masterFingerprint,
        }).catch(() => {});
      });
    } catch (error) {
      const cancelled = signal?.aborted || error?.name === 'AbortError' || error?.code === 'RUN_CANCELLED';
      await store.updateRun(runId, (current) => ({
        ...current,
        state: cancelled ? 'cancelled' : 'failed',
        error: cancelled
          ? { code: 'RUN_CANCELLED', message: 'Run was cancelled.' }
          : { code: error.code || 'TAILOR_FAILED', message: error.message || 'Tailoring failed.' },
        completedAt: new Date().toISOString(),
      }));
    } finally {
      activeRunControllers.delete(runId);
    }
  }

  async function submitTailor(body, { authContext, idempotencyKeyHeader } = {}) {
    const policy = assertEnabled();
    const parsed = validateTailorBody(body, policy, idempotencyKeyHeader);
    const binding = await resolveWorkspaceAndMaster({ resumeId: parsed.resumeId, masterResume: parsed.masterResume });
    const { agentId } = await resolveBackend(policy, { requestedAgentId: parsed.requestedAgentId, model: parsed.model });
    const cacheFingerprint = computeCacheFingerprint({
      ...parsed,
      masterId: binding.masterId,
      masterFingerprint: binding.masterFingerprint,
      targetResumeId: binding.targetItem?.id || null,
      agentId,
      inferencePolicy: policy.inferencePolicy,
    });

    const requestHash = sha256Hex(JSON.stringify({
      cacheFingerprint,
      approvalMode: parsed.approvalMode,
      reuseExisting: parsed.reuseExisting,
    }));

    const candidateRunId = store.newRunId();
    const { tokenId } = authContext;
    const admit = () => admitTailorRun({
      candidateRunId, tokenId, parsed, policy, binding, agentId, cacheFingerprint, requestHash,
    });
    const run = parsed.idempotencyKey
      ? await store.reserveIdempotency({ tokenId, key: parsed.idempotencyKey, requestHash, runId: candidateRunId }, admit)
      : await admit();
    // A new submission and a replay can both return 202. Callers cancelling
    // their own request must be able to distinguish the two without a race.
    const submission = (body) => parsed.idempotencyKey
      ? { ...body, idempotencyReplayed: run.runId !== candidateRunId } : body;
    if (run.runId === candidateRunId && (run.cached || !parsed.wait)) {
      return { statusCode: run.cached ? 200 : 202, body: submission(formatRunForCaller(run, authContext.scopes)) };
    }

    const completion = runCompletions.get(run.runId);
    if (parsed.wait && completion) await waitForCompletion(completion, policy.syncWaitTimeoutMs);
    // Replays and synchronous completions get the same integrity checks as polling.
    const latest = await getRun(run.runId, authContext);
    const statusCode = ['queued', 'running'].includes(latest.state) ? 202 : latest.state === 'failed' ? 422 : 200;
    return { statusCode, body: submission(latest) };
  }

  async function admitTailorRun({ candidateRunId, tokenId, parsed, policy, binding, agentId, cacheFingerprint, requestHash }) {
    const { workspace } = binding;
    if (parsed.reuseExisting) {
      const cached = await tryReuseCached({
        cacheFingerprint,
        approvalMode: parsed.approvalMode,
        pageTarget: parsed.pageTarget,
      });
      if (cached) {
        const now = new Date().toISOString();
        return store.saveRun({
          runId: candidateRunId,
          tokenId,
          state: 'ready',
          cached: true,
          approvalMode: parsed.approvalMode,
          cacheFingerprint,
          idempotencyKey: parsed.idempotencyKey || null,
          requestHash,
          job: { companyName: cached.companyName, jobTitle: cached.jobTitle, sourceUrl: cached.sourceUrl || '' },
          stage: { step: 'done', progress: 100, message: 'Reused verified cached revision.' },
          artifact: cached,
          error: null,
          createdAt: now,
          completedAt: now,
        });
      }
    }

    const q = workspaceQueue(workspace);
    const capacity = policy.maxQueueDepth + (q.running ? 0 : 1);
    if (q.items.length + q.reserved >= capacity) {
      throw integrationError(
        `Integration queue is full (max ${policy.maxQueueDepth} queued jobs per workspace).`,
        'INTEGRATION_QUEUE_FULL',
        429,
      );
    }
    q.reserved += 1;

    const queuePosition = q.items.length + q.reserved;
    const identity = resolveJobIdentity({
      companyName: parsed.companyName,
      jobTitle: parsed.jobTitle,
      companyManual: Boolean(parsed.companyName),
      jobTitleManual: Boolean(parsed.jobTitle),
      jobDescription: parsed.jobDescription,
      sourceUrl: parsed.sourceUrl,
    });
    let runRecord;
    try {
      runRecord = await store.saveRun({
        runId: candidateRunId,
        tokenId,
        state: 'queued',
        cached: false,
        approvalMode: parsed.approvalMode,
        cacheFingerprint,
        idempotencyKey: parsed.idempotencyKey || null,
        requestHash,
        queuePosition,
        job: {
          companyName: identity.companyName || parsed.companyName || '',
          jobTitle: identity.jobTitle || parsed.jobTitle || '',
          sourceUrl: parsed.sourceUrl || '',
        },
        stage: { step: 'queued', progress: 0, message: `Queued at position ${queuePosition}.` },
        artifact: null,
        error: null,
        createdAt: new Date().toISOString(),
      });
    } finally {
      q.reserved = Math.max(0, q.reserved - 1);
    }

    const controller = new AbortController();
    activeRunControllers.set(candidateRunId, controller);
    let resolveCompletion;
    const completion = new Promise((resolve) => { resolveCompletion = resolve; });
    runCompletions.set(candidateRunId, completion);

    q.items.push({
      runId: candidateRunId,
      controller,
      execute: () => executeTailorRun({
        runId: candidateRunId,
        tokenId,
        policy,
        parsed,
        ...binding,
        agentId,
        cacheFingerprint,
        signal: controller.signal,
      }),
      resolve: () => {
        runCompletions.delete(candidateRunId);
        resolveCompletion();
      },
    });
    void drainWorkspaceQueue(workspace);
    return runRecord;
  }

  async function getRun(runId, { scopes }) {
    assertEnabled();
    const run = await recoverRunState(await store.readRun(runId));
    if (!run) throw integrationError('Integration run not found.', 'RUN_NOT_FOUND', 404);
    if (run.state === 'ready') {
      const verified = await verifyPdfFile(run.artifact?.pdfPath, {
        expectedSha256: run.artifact?.pdfSha256,
        maxPageTarget: run.artifact?.pageTarget,
      });
      if (!verified.ok) {
        throw integrationError(
          `Committed revision PDF failed integrity verification: ${verified.reason}`,
          'ARTIFACT_INTEGRITY_FAILED',
          500,
        );
      }
    }
    return formatRunForCaller(run, scopes);
  }

  async function cancelRun(runId, { scopes }) {
    assertEnabled();
    const run = await recoverRunState(await store.readRun(runId));
    if (!run) throw integrationError('Integration run not found.', 'RUN_NOT_FOUND', 404);
    const controller = activeRunControllers.get(runId);
    if (controller) {
      controller.abort(integrationError('Run was cancelled.', 'RUN_CANCELLED', 499));
      for (const state of queuesByWorkspace.values()) {
        const idx = state.items.findIndex((item) => item.runId === runId);
        if (idx >= 0) {
          const [removed] = state.items.splice(idx, 1);
          activeRunControllers.delete(runId);
          await store.updateRun(runId, (current) => ({
            ...current,
            state: 'cancelled',
            queuePosition: undefined,
            error: { code: 'RUN_CANCELLED', message: 'Run was cancelled while queued.' },
            completedAt: new Date().toISOString(),
          }));
          removed.resolve();
        }
      }
    }
    return getRun(runId, { scopes });
  }

  async function listResumes({ query = '', limit = 20 }) {
    assertEnabled();
    const { items } = await libraryRoutes.library.list();
    const q = normalizeText(query).toLowerCase();
    const drafts = items
      .filter((item) => item.kind === 'draft' && item.canLoad)
      .map((item) => ({
        resumeId: item.id,
        ...maskedJob(item),
        latestVersion: item.activeVersion ?? item.versions?.at(-1)?.version ?? 1,
        updatedAt: item.updatedAt,
      }))
      .filter((item) => !q || [item.companyName, item.jobTitle, item.sourceUrl]
        .some((field) => field.toLowerCase().includes(q)))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
    return { items: drafts };
  }

  async function getResumeDetails(resumeId) {
    assertEnabled();
    if (!RESUME_ID_RE.test(String(resumeId || ''))) {
      throw integrationError('Invalid resumeId.', 'INVALID_REQUEST', 400);
    }
    const item = await libraryRoutes.library.lookup(resumeId);
    if (!item || item.kind !== 'draft' || !item.canLoad) {
      throw integrationError('Resume not found.', 'RESUME_NOT_FOUND', 404);
    }
    const tailor = await libraryRoutes.scopedService(item.workspace);
    const details = await tailor.getTailoredDetails(item.folderSlug);
    const versions = [];
    for (const rev of details?.revisions || []) {
      const snap = await tailor.readRevisionSnapshot(item.folderSlug, rev.version);
      versions.push({
        version: rev.version,
        createdAt: rev.createdAt,
        pageCount: rev.pageCount ?? null,
        pageTarget: rev.pageTarget ?? details?.pageTarget ?? 1,
        hasPdf: Boolean(snap?.pdfPath),
        pdfSha256: snap?.metadata?.pdfSha256 || null,
        approvalProvenance: snap?.metadata?.approvalProvenance || null,
        ...maskedRevisionText(rev),
        pdfUrl: `/api/v1/resumes/${item.id}/versions/${rev.version}/pdf`,
        contextUrl: `/api/v1/resumes/${item.id}/versions/${rev.version}/context`,
      });
    }
    return {
      resumeId: item.id,
      ...maskedJob(details || item),
      activeVersion: details?.activeVersion ?? versions.at(-1)?.version ?? 1,
      versions,
    };
  }

  async function readVersionPdf(resumeId, version) {
    assertEnabled();
    if (!RESUME_ID_RE.test(String(resumeId || '')) || !Number.isSafeInteger(version) || version < 1) {
      throw integrationError('Invalid resumeId or version.', 'INVALID_REQUEST', 400);
    }
    const item = await libraryRoutes.library.lookup(resumeId);
    if (!item || item.kind !== 'draft' || !item.canLoad) {
      throw integrationError('Resume not found.', 'RESUME_NOT_FOUND', 404);
    }
    const tailor = await libraryRoutes.scopedService(item.workspace);
    const snapshot = await tailor.readRevisionSnapshot(item.folderSlug, version);
    if (!snapshot?.pdfPath) {
      throw integrationError('Revision PDF not found.', 'VERSION_NOT_FOUND', 404);
    }
    const verified = await verifyPdfFile(snapshot.pdfPath, {
      expectedSha256: snapshot.metadata.pdfSha256,
      maxPageTarget: snapshot.metadata.pageTarget,
    });
    if (!verified.ok) {
      throw integrationError(`Revision PDF failed verification: ${verified.reason}`, 'ARTIFACT_INTEGRITY_FAILED', 500);
    }
    return {
      bytes: verified.bytes,
      pdfSha256: verified.sha256,
      pdfPath: snapshot.pdfPath,
      pdfFilename: snapshot.metadata.pdfFilename || `resume-${item.folderSlug}-v${version}.pdf`,
    };
  }

  async function readVersionContext(resumeId, version, { scopes }) {
    const policy = assertEnabled();
    if (!RESUME_ID_RE.test(String(resumeId || '')) || !Number.isSafeInteger(version) || version < 1) {
      throw integrationError('Invalid resumeId or version.', 'INVALID_REQUEST', 400);
    }
    const item = await libraryRoutes.library.lookup(resumeId);
    if (!item || item.kind !== 'draft' || !item.canLoad) {
      throw integrationError('Resume not found.', 'RESUME_NOT_FOUND', 404);
    }
    const tailor = await libraryRoutes.scopedService(item.workspace);
    const snapshot = await tailor.readRevisionSnapshot(item.folderSlug, version);
    const versionFile = snapshot?.texPath && await readRegularFileNoFollow(snapshot.texPath);
    if (!versionFile) {
      throw integrationError('Revision snapshot not found.', 'VERSION_NOT_FOUND', 404);
    }
    const versionTex = versionFile.bytes.toString('utf8');
    const { metadata } = snapshot;
    const { projectedLatex, mask } = createApplicationContextPrivacy(versionTex);

    // Supplement the version with live confirmed facts only while the exact
    // originating master is still available. Never archive deleted library notes.
    let confirmedExperiences = [];
    if (metadata.masterId && metadata.masterId === resumeMasterId(item.workspace, item.masterFilename) &&
        metadata.masterFingerprint) {
      const master = await libraryRoutes.readExperienceMaster(item.id, item.masterFilename).catch(() => null);
      if (master && sha256Hex(master.masterTex) === metadata.masterFingerprint) {
        confirmedExperiences = await experienceLibrary.confirmed(master.masterPath).catch(() => []);
      }
    }

    return {
      resumeId: item.id,
      version,
      ...maskedJob(metadata, mask),
      pageCount: metadata.pageCount ?? null,
      pageTarget: metadata.pageTarget ?? 1,
      pdfSha256: metadata.pdfSha256 || null,
      approvalProvenance: metadata.approvalProvenance || null,
      ...maskedRevisionText(metadata, mask),
      resumePlainText: mask(extractPlainResumeText(projectedLatex)),
      experienceFacts: confirmedExperiences.map((entry) => ({
        id: entry.id,
        targetKey: entry.targetKey,
        text: mask(entry.formattedText || entry.text),
      })),
      contact: policy.allowContactRead && scopes.has('contact:read') ? extractContactInfo(versionTex) : null,
    };
  }

  async function getHealth() {
    const policy = assertEnabled();
    const health = await service.getHealth({ inferencePolicy: policy.inferencePolicy });
    const defaultBackend = await resolveBackend(policy, { health }).catch(() => ({ agentId: null, available: false }));
    return {
      ok: true,
      apiVersion: 'v1',
      resumeConfigured: config.resumeConfigured,
      activeMaster: config.resumeMasterFilename || listMasterResumes(config.resumeRepoDir)[0]?.filename || null,
      latexAvailable: Boolean(health.latex.installed),
      inferencePolicy: policy.inferencePolicy,
      defaultApprovalMode: policy.defaultApprovalMode,
      allowUnattendedAuto: policy.allowUnattendedAuto,
      allowContactRead: policy.allowContactRead,
      defaultBackend,
      queue: { ...queueStats(), maxDepth: policy.maxQueueDepth },
    };
  }

  // --- Owner-only approval operations (NEVER accessible via Integration Token) ---

  async function listOwnerApprovals({ status = 'pending' } = {}) {
    const entries = await store.listApprovals({ status });
    return { items: entries.map(publicApproval) };
  }

  async function readOwnerApprovalPdf(approvalId) {
    const entry = await store.readApproval(approvalId);
    if (!entry || entry.status !== 'pending') {
      throw integrationError('Pending approval not found.', 'APPROVAL_NOT_FOUND', 404);
    }
    const { pdfBytes } = store.verifyApprovalPayload(entry);
    return {
      bytes: pdfBytes,
      pdfFilename: entry.pdfFilename || `approval-${approvalId}.pdf`,
      pdfSha256: entry.pdfSha256,
    };
  }

  async function approvePending(approvalId) {
    const entry = await store.readApproval(approvalId);
    if (!entry) throw integrationError('Approval not found.', 'APPROVAL_NOT_FOUND', 404);
    if (entry.status === 'approved' && entry.committedArtifact) {
      const verified = await verifyPdfFile(entry.committedArtifact.pdfPath, {
        expectedSha256: entry.pdfSha256,
        maxPageTarget: entry.pageTarget,
      });
      if (!verified.ok) throw integrationError(verified.reason, 'ARTIFACT_INTEGRITY_FAILED', 500);
      return { approval: publicApproval(entry), artifact: entry.committedArtifact };
    }
    if (entry.status !== 'pending') {
      throw integrationError(`Approval is already ${entry.status}.`, 'APPROVAL_NOT_PENDING', 409);
    }

    async function publish(lockedItem, lockedWorkspace, current, markPublishing) {
      if (current.workspace !== lockedWorkspace || current.masterId !== resumeMasterId(lockedWorkspace, current.masterFilename)) {
        throw integrationError('The resume workspace changed since staging.', 'RESUME_VERSION_CONFLICT', 409);
      }
      const { latex, pdfBytes } = store.verifyApprovalPayload(current);
      const verifiedPdf = await inspectResumePdf(pdfBytes).catch(() => null);
      if (!Number.isSafeInteger(verifiedPdf?.pageCount) || verifiedPdf.pageCount !== current.pageCount) {
        throw integrationError('Staged PDF page count could not be verified.', 'APPROVAL_CORRUPTED', 500);
      }
      if (verifiedPdf.pageCount > current.pageTarget) {
        throw integrationError('Staged PDF exceeds page target.', 'PAGE_TARGET_EXCEEDED', 422);
      }

      const tailor = await libraryRoutes.scopedService(lockedWorkspace);
      const masterPath = path.join(lockedWorkspace, current.masterFilename);
      const masterSource = await fs.readFile(masterPath, 'utf8').catch(() => null);
      if (!masterSource || sha256Hex(masterSource) !== current.masterFingerprint) {
        throw integrationError('Master resume changed since this approval was staged.', 'RESUME_VERSION_CONFLICT', 409);
      }

      let committed;
      if (current.targetResumeId) {
        if (lockedItem?.id !== current.targetResumeId || lockedItem.kind !== 'draft' || !lockedItem.canLoad) {
          throw integrationError('Target draft resume is no longer available.', 'RESUME_NOT_FOUND', 404);
        }
        const activeTexAsset = lockedItem.files.tex;
        const baseBytes = activeTexAsset ? await fs.readFile(activeTexAsset.path) : null;
        if (!baseBytes || reviewFingerprint(current.baseVersion, baseBytes) !== current.baseFingerprint) {
          throw integrationError('Target draft changed since this approval was staged.', 'RESUME_VERSION_CONFLICT', 409);
        }
        await markPublishing();
        committed = await tailor.saveManualRevision({
          folderSlug: lockedItem.folderSlug,
          masterFilename: current.masterFilename,
          base: { version: current.baseVersion, bytes: baseBytes },
          rendered: {
            latex,
            pdf: pdfBytes,
            logSummary: { pageCount: current.pageCount, overfullHboxCount: current.overfullHboxCount ?? 0 },
            experience: current.experience || null,
            changeSummary: current.changeSummary || [],
          },
          candidateId: current.approvalId,
          pageTarget: current.pageTarget,
          mode: 'regenerate',
          retainedReview: {
            jobDescription: current.jobDescription,
            sourceUrl: current.sourceUrl,
            companyName: current.companyName,
            jobTitle: current.jobTitle,
            matchedKeywords: current.matchedKeywords || [],
            missingKeywords: current.missingKeywords || [],
            masterId: current.masterId,
            masterFingerprint: current.masterFingerprint,
            templateId: current.templateId,
            cacheFingerprint: current.cacheFingerprint,
            approvalProvenance: 'owner_approved',
            integrationRunId: current.integrationRunId,
          },
        });
      } else {
        await markPublishing();
        committed = await tailor.commitApprovedInitialDraft({
          ...current,
          latex,
          pdfBytes,
          approvalProvenance: 'owner_approved',
        });
      }

      const snapshot = await tailor.readRevisionSnapshot(committed.folderSlug, committed.activeVersion);
      const verified = await verifyPdfFile(snapshot?.pdfPath, {
        expectedSha256: current.pdfSha256,
        maxPageTarget: current.pageTarget,
      });
      if (!verified.ok) {
        throw integrationError(`Committed PDF failed verification: ${verified.reason}`, 'ARTIFACT_INTEGRITY_FAILED', 500);
      }

      const finalResumeId = resumeItemId('draft', lockedWorkspace, committed.folderSlug);
      const artifact = {
        resumeId: finalResumeId,
        version: committed.activeVersion,
        folderSlug: committed.folderSlug,
        companyName: committed.companyName,
        jobTitle: committed.jobTitle,
        sourceUrl: committed.sourceUrl || '',
        pdfPath: snapshot.pdfPath,
        pdfFilename: committed.pdfFilename,
        pdfSha256: verified.sha256,
        pdfSizeBytes: verified.size,
        pageCount: committed.pageCount,
        pageTarget: committed.pageTarget,
        approvalProvenance: 'owner_approved',
        matchedKeywords: current.matchedKeywords || [],
        missingKeywords: current.missingKeywords || [],
        changeSummary: current.changeSummary || [],
      };

      return { ...current, status: 'approved', approvedAt: new Date().toISOString(), committedArtifact: artifact };
    }

    // Supersession also takes the workspace lock before the approval lock.
    const updated = await libraryRoutes.inWorkspace(entry.targetResumeId || '', (item, workspace) =>
      store.updateApproval(approvalId, (current, markPublishing) => publish(item, workspace, current, markPublishing)));
    if (updated?.status !== 'approved') {
      throw integrationError('Approval is no longer pending.', 'APPROVAL_NOT_PENDING', 409);
    }
    const artifact = updated.committedArtifact;
    await store.updateRun(updated.integrationRunId, (record) => ({
      ...record,
      state: 'ready',
      artifact,
      completedAt: updated.approvedAt,
      stage: { step: 'done', progress: 100, message: 'Approved by owner.' },
    }));
    // The cache is a derived index. Failure to update it must not undo approval.
    await store.recordCacheEntry(updated.cacheFingerprint, {
      ...artifact,
      workspace: updated.workspace,
      masterId: updated.masterId,
      masterFingerprint: updated.masterFingerprint,
    }).catch(() => {});
    return { approval: publicApproval(updated), artifact };
  }

  async function rejectPending(approvalId, { reason = '' } = {}) {
    const entry = await store.readApproval(approvalId);
    if (!entry) throw integrationError('Approval not found.', 'APPROVAL_NOT_FOUND', 404);
    if (entry.publicationStarted) {
      throw integrationError('Approval is already being published.', 'APPROVAL_NOT_PENDING', 409);
    }
    if (entry.status !== 'pending') {
      throw integrationError(`Approval is already ${entry.status}.`, 'APPROVAL_NOT_PENDING', 409);
    }
    const rejectedAt = new Date().toISOString();
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    const updated = await store.updateApproval(approvalId, (record) => ({
      ...record,
      status: 'rejected',
      rejectedAt,
      rejectionReason: cleanReason || null,
    }));
    if (updated?.status !== 'rejected') {
      throw integrationError('Approval is no longer pending.', 'APPROVAL_NOT_PENDING', 409);
    }
    if (entry.integrationRunId) {
      await store.updateRun(entry.integrationRunId, (record) => ({
        ...record,
        state: 'rejected',
        rejectionReason: cleanReason || null,
        completedAt: rejectedAt,
        stage: { step: 'rejected', progress: 100, message: 'Rejected by owner.' },
      }));
    }
    return { approval: publicApproval(updated) };
  }

  function dispose() {
    for (const controller of activeRunControllers.values()) {
      controller.abort(integrationError('Companion shutting down.', 'RUN_INTERRUPTED', 503));
    }
    activeRunControllers.clear();
  }

  return {
    getHealth,
    submitTailor,
    getRun,
    cancelRun,
    listResumes,
    getResumeDetails,
    readVersionPdf,
    readVersionContext,
    listOwnerApprovals,
    readOwnerApprovalPdf,
    approvePending,
    rejectPending,
    dispose,
  };
}

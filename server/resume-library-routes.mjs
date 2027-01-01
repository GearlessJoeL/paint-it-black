import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { buildToolEnv, listMasterResumes } from './config.mjs';
import { resolveJobIdentity, sameJobPosting } from '../extension/shared/job-identity.js';
import { ResumeLibrary } from './resume-library.mjs';
import { createResumeEditor, RESUME_EDITOR_ORIGIN } from './resume-editor.mjs';
import { activateResumeMaster, MAX_RESUME_UPLOAD_BYTES } from './resume-setup.mjs';
import { resumeItemId, resumeMasterId } from './resume-workspaces.mjs';
import { discardPendingEdit, hasPendingDraftEdit, peekPendingEdit } from './structured-edit-confirm.mjs';
import { gapReviewStale } from './job-gap-review.mjs';
import { TailorService } from './tailor-service.mjs';
import { createReviewStore, publicCandidate, reviewError, reviewFingerprint } from './review-store.mjs';
import { matchesSavedExperience } from './experience-overlay.mjs';

const ACTION_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/(load|delete|pdf|tex)$/;
const DETAILS_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})$/;
const EDITOR_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/editor(?:\/(render|save|sections|gaps))?$/;
const CANDIDATE_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/candidate(?:\/(pdf))?$/;
const VERSION_RESTORE_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/revisions\/(\d+)\/restore$/;
const PAGE_TARGET_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/page-target$/;
const TAILOR_METHODS = {
  '/api/chat': 'runChatTurn', '/api/regenerate': 'runRegenerateJob', '/api/tailor': 'runTailorJob',
};

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function requireEditorRequest(req) {
  if (req.headers.origin !== RESUME_EDITOR_ORIGIN) fail(403, 'Open the TeX editor in Paint It Black.');
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'Send editor requests as JSON.');
  }
}

function presentDraft(draft, workspace) {
  if (!draft?.folderSlug) return draft;
  const resumeId = resumeItemId('draft', workspace, draft.folderSlug);
  const directory = `/api/resumes/${resumeId}`;
  const hasPdf = draft.hasPdf !== false;
  const hasTex = draft.hasTex !== false;
  const pinned = draft.revisions?.find(({ version }) => version === draft.activeVersion);
  const query = pinned ? `?version=${pinned.version}` : '';
  const downloadUrl = hasPdf ? `${directory}/pdf${query}` : null;
  const texUrl = hasTex ? `${directory}/tex${query}` : null;
  return {
    ...draft, resumeId, masterId: resumeMasterId(workspace, draft.masterUsed),
    downloadUrl, tailoredDownloadUrl: downloadUrl, texUrl, hasPdf, hasTex,
    activePdfUrl: downloadUrl, activeTexUrl: texUrl, activeHasPdf: hasPdf, activeHasTex: hasTex,
    revisions: (draft.revisions || []).map((revision) => ({
      ...revision, ...archivedFiles(resumeId, { pdf: revision.hasPdf !== false, tex: revision.hasTex !== false }, revision.version),
    })),
  };
}

function versionNumber(value) {
  if (value === null) return undefined;
  const version = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(version) || version < 1) fail(400, 'Invalid resume version.');
  return version;
}

function archivedVersion(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) fail(400, 'Invalid resume version.');
  return value;
}

function archivedFiles(id, files, version) {
  const directory = `/api/resumes/${id}`;
  const query = version ? `?version=${version}` : '';
  return {
    hasPdf: Boolean(files.pdf),
    hasTex: Boolean(files.tex),
    pdfUrl: files.pdf ? `${directory}/pdf${query}` : null,
    texUrl: files.tex ? `${directory}/tex${query}` : null,
  };
}

async function openAsset(asset) {
  if (!asset) fail(404, 'This resume file is unavailable.');
  const file = await fs.open(asset.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) fail(404, 'This resume file is unavailable.');
    throw error;
  });
  try {
    const [stat, current, location] = await Promise.all([
      file.stat(), fs.lstat(asset.path).catch(() => null), fs.realpath(asset.path).catch(() => null),
    ]);
    if (!stat.isFile() || !current?.isFile() || location !== asset.path ||
        current.dev !== stat.dev || current.ino !== stat.ino) fail(404, 'This resume file is unavailable.');
    return { file, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function sendAsset(res, asset, type, inline) {
  const { file, size } = await openAsset(asset);
  const filename = path.basename(asset.filename).replace(/[\r\n\u0000]/g, '');
  const asciiName = filename.replace(/[^\x20-\x7E]|["\\]/g, '_');
  const utf8Name = encodeURIComponent(filename.toWellFormed()).replace(/[!'()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16));
  try {
    res.writeHead(200, {
      'Content-Type': type === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8',
      'Content-Length': size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(file.createReadStream(), res);
  } finally {
    await file.close().catch(() => {});
  }
}

export function createResumeLibraryRoutes({ config, registry, service, experienceLibrary, resumeSetup, manualTexCompiler, sendJson, readJsonBody }) {
  const library = new ResumeLibrary({ config, activateMaster: (item) =>
    activateResumeMaster(config, item.workspace, { filename: item.masterFilename }) });
  const reviewStore = createReviewStore(config.dataDir);
  const activeWorkspaces = new Set();
  let pendingJobs = 0;
  let mutatingLibrary = false;

  async function exclusive(task) {
    if (mutatingLibrary || pendingJobs) fail(409, 'Wait for the current resume operation to finish.');
    mutatingLibrary = true;
    try { return await task(); } finally { mutatingLibrary = false; }
  }

  async function importResume(body) {
    const result = await resumeSetup.importResume(body);
    service.env = buildToolEnv(config);
    return result;
  }

  async function localWorkspacePath(workspace) {
    const active = config.resumeRepoDir;
    return active && workspace === await fs.realpath(active).catch(() => null) ? active : workspace;
  }

  async function scopedService(workspace) {
    if (await localWorkspacePath(workspace) === config.resumeRepoDir) return service;
    return new TailorService({ config: { ...config, resumeRepoDir: workspace,
      resumeLibraryRoots: [...new Set([config.resumeRepoDir, ...(config.resumeLibraryRoots || [])])] }, registry,
      experienceLibrary, renderer: manualTexCompiler });
  }

  async function readExperienceMaster(resumeId, expectedMaster) {
    const item = await library.lookup(resumeId);
    if (!item) fail(404, 'This resume is no longer in the library. Retrieve it again from Resumes.');
    if (!item.canLoad || !item.masterFilename || !['master', 'draft'].includes(item.kind)) {
      fail(409, 'The editable master for this resume is unavailable.');
    }
    if (expectedMaster != null && expectedMaster !== item.masterFilename) {
      fail(409, 'The selected master changed. Reload the experience library and try again.');
    }
    const masterPath = path.join(await localWorkspacePath(item.workspace), item.masterFilename);
    const { file } = await openAsset({ path: path.join(item.workspace, item.masterFilename) });
    try {
      return { masterPath, masterTex: await file.readFile('utf8') };
    } finally {
      await file.close();
    }
  }

  const editor = createResumeEditor({
    compiler: manualTexCompiler, library, experienceLibrary, readExperienceMaster,
    async stageCandidate(resumeId, candidate) {
      const item = await library.lookup(resumeId);
      if (item?.kind !== 'draft' || !item.canLoad) fail(409, 'This draft is no longer editable.');
      await candidateBase(item, candidate);
      return reviewStore.stage(resumeId, { ...candidate, sourceUrl: item.sourceUrl || '' });
    },
    async checkSectionReview(item, gapReview) {
      const tailor = await scopedService(item.workspace);
      const details = await tailor.getTailoredDetails(item.folderSlug);
      if (!details || details.activeVersion !== (item.activeVersion ?? item.versions.at(-1)?.version ?? 1)) {
        throw reviewError('The active resume changed. Reload its sections.', 'RESUME_VERSION_CONFLICT');
      }
      if (await readCandidate(item, tailor, details)) throw sectionReviewExists();
      if (gapReview && hasPendingDraftEdit(service.registry, item)) throw sectionReviewExists();
      return details;
    },
    stageSectionCandidate(resumeId, candidate, signal) {
      return inWorkspace(resumeId, async (item, workspace) => {
        if (item?.kind !== 'draft' || !item.canLoad) {
          throw reviewError('This draft is no longer editable.', 'RESUME_VERSION_CONFLICT');
        }
        const tailor = await scopedService(workspace);
        const [details, pending] = await Promise.all([
          tailor.getTailoredDetails(item.folderSlug), reviewStore.read(resumeId),
        ]);
        if (!details || details.activeVersion !== candidate.baseVersion || details.pageTarget !== candidate.basePageTarget) {
          throw reviewError('The draft or page target changed. Reload the sections before previewing.', 'RESUME_VERSION_CONFLICT');
        }
        if (pending && !publishedReview(details, pending.id)) throw sectionReviewExists();
        checkGapReview(item, candidate, details);
        await candidateBase(item, candidate);
        signal.throwIfAborted();
        return reviewStore.stage(resumeId, { ...candidate, replacesId: pending?.id, sourceUrl: item.sourceUrl || '' });
      });
    },
    async readJobDescription(item) {
      const service = await scopedService(item.workspace);
      return (await service.getTailoredDetails(item.folderSlug))?.jobDescription || '';
    },
    async readSource(asset) {
      const { file, size } = await openAsset(asset);
      try {
        if (size > MAX_RESUME_UPLOAD_BYTES) fail(413, 'This TeX source is too large to display.');
        const bytes = Buffer.alloc(size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== size) fail(409, 'The TeX source changed while it was being read.', 'RESUME_VERSION_CONFLICT');
        return bytes.subarray(0, size);
      } finally {
        await file.close();
      }
    },
    publish(resumeId, candidateId, save) {
      return inWorkspace(resumeId, async (item, workspace) => {
        if (item?.kind !== 'draft' || !item.canLoad) fail(409, 'This draft is no longer editable.');
        return reviewStore.use(resumeId, async (entry, remove) => {
          if (!candidateId || entry?.id !== candidateId) {
            throw reviewError('This preview was discarded or replaced. Open the latest preview.', 'RENDER_STALE');
          }
          const result = await save(await scopedService(workspace), item);
          await remove().catch(() => {});
          return presentDraft(result, workspace);
        });
      });
    },
  });

  async function loadArchive(item, requestedVersion) {
    const version = archivedVersion(requestedVersion);
    const versions = new Map(item.versions.map((revision) => [revision.version, revision]));
    const activeVersion = item.activeVersion ?? item.versions.at(-1)?.version ?? 1;
    const viewingVersion = version ?? activeVersion;
    const activeSnapshot = versions.get(activeVersion);
    const selectedSnapshot = version === undefined ? activeSnapshot : versions.get(version);
    if (version !== undefined && !selectedSnapshot && version !== activeVersion) {
      fail(404, 'This resume version is unavailable. Refresh the resume list.');
    }
    const active = archivedFiles(item.id, activeSnapshot?.files || item.files, activeSnapshot?.version);
    const selected = selectedSnapshot
      ? archivedFiles(item.id, selectedSnapshot.files, viewingVersion)
      : active;

    const draftService = item.kind === 'draft' && item.canLoad ? await scopedService(item.workspace) : null;
    const details = await draftService?.getTailoredDetails(item.folderSlug);
    const recordedRevisions = new Map((details?.revisions || []).map((entry) => [entry.version, entry]));
    const revisions = item.versions.map(({ version: number, files }) => ({
      ...recordedRevisions.get(number), version: number, ...archivedFiles(item.id, files, number),
    }));
    const draft = {
      ...details,
      ...(details && { masterUsed: item.masterFilename }),
      masterId: item.masterId,
      resumeId: item.id,
      folderSlug: item.folderSlug || item.positionSlug,
      jobId: details?.jobId || item.id,
      name: item.name,
      companyName: item.companyName,
      jobTitle: item.jobTitle,
      sourceUrl: details?.sourceUrl || item.sourceUrl || '',
      pdfFilename: details?.pdfFilename || item.filename.replace(/\.(?:pdf|tex)$/i, '.pdf'),
      readOnly: !details,
      pageTarget: details?.pageTarget ?? 1,
      activeVersion,
      activeHasPdf: active.hasPdf,
      activeHasTex: active.hasTex,
      activePdfUrl: active.pdfUrl,
      activeTexUrl: active.texUrl,
      viewingVersion,
      revisions,
      ...selected,
      downloadUrl: selected.pdfUrl,
      tailoredDownloadUrl: selected.pdfUrl,
    };
    if (details && selectedSnapshot) {
      draft.texPath = selectedSnapshot.files.tex?.path || null;
      draft.pdfPath = selectedSnapshot.files.pdf?.path || null;
      draft.pdfSizeBytes = selectedSnapshot.files.pdf?.size ?? null;
    }
    if (details) draft.candidate = await readCandidate(item, draftService, details).catch(() => null);
    return { kind: 'draft', resumeId: item.id, viewingVersion, draft };
  }

  async function loadItem(item, settings) {
    if (item.kind === 'draft' || item.kind === 'legacy') return loadArchive(item, settings.version);
    if (!item.canLoad) fail(409, 'This resume is available for preview and export. Its editable source is unavailable.');
    if (item.kind === 'master') {
      return { kind: 'master', resumeId: item.id, masterFilename: item.masterFilename, name: item.name };
    }

    const format = item.files.tex ? 'tex' : 'pdf';
    const asset = await library.asset(item.id, format);
    const { file, size } = await openAsset(asset);
    let contentBase64;
    try {
      if (size > MAX_RESUME_UPLOAD_BYTES) fail(400, 'Choose a resume smaller than 8 MB to import.');
      contentBase64 = (await file.readFile()).toString('base64');
    } finally {
      await file.close();
    }
    const imported = await importResume({ ...settings, activate: false, format, filename: asset.filename, contentBase64 });
    const workspace = await fs.realpath(imported.resumeRepoDir);
    return { kind: 'master', resumeId: resumeItemId('source', workspace, 'resume'),
      masterFilename: 'resume.tex', name: imported.filename };
  }

  async function handle(req, res, url) {
    if (url.pathname !== '/api/resumes' && !url.pathname.startsWith('/api/resumes/')) return false;
    if (req.headers.origin && !req.headers.origin.startsWith('chrome-extension://')) {
      fail(403, 'Open the resume library in the Chrome extension.');
    }

    if (req.method === 'GET' && url.pathname === '/api/resumes') {
      sendJson(res, 200, await library.list());
      return true;
    }

    const candidateRoute = CANDIDATE_ROUTE.exec(url.pathname);
    if (candidateRoute && req.method === 'GET' && candidateRoute[2]) {
      const [, resumeId] = candidateRoute;
      const item = await library.lookup(resumeId);
      const entry = item?.kind === 'draft' && await reviewStore.read(resumeId);
      if (!entry || entry.id !== url.searchParams.get('candidateId')) fail(404, 'This candidate is unavailable.');
      const { pdf } = reviewStore.rendered(entry);
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length,
        'Content-Disposition': 'inline', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(pdf);
      return true;
    }
    if (candidateRoute && req.method === 'POST' && !candidateRoute[2]) {
      requireEditorRequest(req);
      const body = await readJsonBody(req, 16 * 1024);
      sendJson(res, 200, await handleCandidate(candidateRoute[1], body));
      return true;
    }

    const details = DETAILS_ROUTE.exec(url.pathname);
    if (req.method === 'POST' && details) {
      requireEditorRequest(req);
      const body = await readJsonBody(req, 16 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid resume details request.');
      const item = await library.lookup(details[1]);
      if (!item || !['draft', 'legacy'].includes(item.kind)) fail(404, 'This archived resume is unavailable.');
      sendJson(res, 200, await loadArchive(item, archivedVersion(body.version)));
      return true;
    }

    const edit = EDITOR_ROUTE.exec(url.pathname);
    if (req.method === 'POST' && edit) {
      requireEditorRequest(req);
      const [ , resumeId, operation ] = edit;
      const body = await readJsonBody(req, operation === 'render' ? 4 * 1024 * 1024 : operation === 'gaps' ? 512 * 1024 : 16 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid editor request.');
      const abort = new AbortController();
      res.once('close', () => { if (!res.writableEnded) abort.abort(); });
      const result = await editor[operation || 'read'](resumeId, body, abort.signal);
      if (!res.destroyed) sendJson(res, 200, result);
      return true;
    }

    const target = PAGE_TARGET_ROUTE.exec(url.pathname);
    if (req.method === 'POST' && target) {
      const { pageTarget, baseVersion } = await readJsonBody(req, 4096) || {};
      if (!Number.isSafeInteger(pageTarget) || pageTarget < 1 ||
          !Number.isSafeInteger(baseVersion) || baseVersion < 1) fail(400, 'Choose a valid page target and draft revision.');
      const draft = await inWorkspace(target[1], async (item, workspace) => {
        if (item?.kind !== 'draft' || !item.canLoad) fail(409, 'This draft is no longer editable.');
        const service = await scopedService(workspace);
        return presentDraft(await service.setPageTarget(item.folderSlug, pageTarget, baseVersion), workspace);
      });
      sendJson(res, 200, draft);
      return true;
    }

    const restore = VERSION_RESTORE_ROUTE.exec(url.pathname);
    const action = ACTION_ROUTE.exec(url.pathname);
    if (req.method === 'GET' && action && ['pdf', 'tex'].includes(action[2])) {
      const version = versionNumber(url.searchParams.get('version'));
      const asset = await library.asset(action[1], action[2], version);
      await sendAsset(res, asset, action[2], url.searchParams.get('inline') === '1');
      return true;
    }

    if (req.method === 'POST' && (restore || action && ['load', 'delete'].includes(action[2]))) {
      if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        fail(415, 'Send resume actions as JSON.');
      }
      const body = await readJsonBody(req, 16 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid resume action.');
      const result = await exclusive(async () => {
        const id = (restore || action)[1];
        if (!restore && action[2] === 'delete') {
          if (await reviewStore.read(id)) {
            throw reviewError('Review or discard the pending preview before deleting this draft.', 'RESUME_REVIEW_EXISTS');
          }
          return library.delete(id, { replacementId: body.replacementId, previousMasterOf: body.previousMasterOf });
        }
        const item = await library.lookup(id);
        if (!item) fail(404, 'This resume is no longer in the library.');
        if (!restore) return loadItem(item, body);
        if (item.kind !== 'draft') fail(400, 'Choose a version of a tailored draft.');
        if (!item.canLoad) fail(409, 'This draft is read-only. Its editable source is unavailable.');
        const version = versionNumber(restore[2]);
        const draft = await (await scopedService(item.workspace)).restoreRevision(item.folderSlug, version);
        return presentDraft(draft, item.workspace);
      });
      sendJson(res, 200, result);
      return true;
    }
    fail(404, 'Resume library route not found.');
  }

  async function withWorkspaceLock(workspace, task) {
    if (mutatingLibrary) {
      throw Object.assign(new Error('Wait for the resume library operation to finish.'), { statusCode: 409, code: 'WORKSPACE_BUSY' });
    }
    pendingJobs += 1;
    let reserved = false;
    try {
      if (activeWorkspaces.has(workspace)) {
        throw Object.assign(new Error('A resume operation is already running in this workspace.'), { statusCode: 409, code: 'WORKSPACE_BUSY' });
      }
      activeWorkspaces.add(workspace);
      reserved = true;
      return await task();
    } finally {
      if (reserved) activeWorkspaces.delete(workspace);
      pendingJobs -= 1;
    }
  }

  async function inWorkspace(resumeId, task) {
    if (mutatingLibrary) {
      throw Object.assign(new Error('Wait for the resume library operation to finish.'), { statusCode: 409, code: 'WORKSPACE_BUSY' });
    }
    pendingJobs += 1;
    let workspace;
    let reserved = false;
    try {
      const item = resumeId ? await library.lookup(resumeId) : null;
      workspace = item?.workspace || await fs.realpath(config.resumeRepoDir).catch(() => path.resolve(config.resumeRepoDir));
      if (activeWorkspaces.has(workspace)) {
        throw Object.assign(new Error('A resume operation is already running in this workspace.'), { statusCode: 409, code: 'WORKSPACE_BUSY' });
      }
      activeWorkspaces.add(workspace);
      reserved = true;
      return await task(item, workspace);
    } finally {
      if (reserved) activeWorkspaces.delete(workspace);
      pendingJobs -= 1;
    }
  }

  async function candidateBase(item, entry) {
    const version = item.activeVersion ?? item.versions.at(-1)?.version ?? 1;
    const asset = item.files.tex && await openAsset(item.files.tex).catch(() => null);
    const bytes = asset && await asset.file.readFile().finally(() => asset.file.close());
    if (!bytes || entry.baseVersion !== version || entry.baseFingerprint !== reviewFingerprint(version, bytes)) {
      throw reviewError('The saved draft changed. Compare your candidate with the latest revision before applying.', 'RESUME_VERSION_CONFLICT');
    }
    return { version, bytes };
  }

  function publishedReview(details, id) {
    return details?.revisions?.find(({ candidateId, version }) => candidateId === id && version <= details.activeVersion);
  }

  function sectionReviewExists() {
    return reviewError('Review or discard the pending changes before starting another review.', 'RESUME_REVIEW_EXISTS');
  }

  function checkGapReview(item, entry, details) {
    if (entry.review?.kind !== 'job-gaps') return;
    if (hasPendingDraftEdit(service.registry, item)) throw sectionReviewExists();
    if (gapReviewStale(entry.review, details) || entry.basePageTarget !== details.pageTarget) {
      throw reviewError('The job, page target or preview changed or expired. Discard it and check again.', 'RESUME_VERSION_CONFLICT');
    }
  }

  async function readCandidate(item, tailor, details) {
    const entry = await reviewStore.read(item.id);
    if (!entry) return null;
    const existing = details || await tailor.getTailoredDetails(item.folderSlug);
    if (publishedReview(existing, entry.id)) return null;
    const conflict = gapReviewStale(entry.review, existing) ||
      (entry.basePageTarget !== undefined && entry.basePageTarget !== existing?.pageTarget) ||
      await candidateBase(item, entry).then(() => false, () => true);
    return { ...publicCandidate(entry), conflict };
  }

  async function recoverRunResult(runId, requestedResumeId) {
    const { items } = await library.list();
    const drafts = items.filter(({ kind }) => kind === 'draft');
    const selected = drafts.find(({ id }) => id === requestedResumeId);
    const ordered = selected ? [selected, ...drafts.filter((item) => item !== selected)] : drafts;
    for (const { id } of ordered) {
      const item = await library.lookup(id);
      if (!item?.canLoad) continue;
      const tailor = await scopedService(item.workspace);
      const details = await tailor.getTailoredDetails(item.folderSlug);
      const saved = details?.revisions?.find((revision) => revision.runId === runId || revision.candidateId === runId);
      if (saved) return { draft: { resumeId: id, version: saved.version } };
      const candidate = await readCandidate(item, tailor, details);
      if (candidate?.id === runId) return { candidate };
    }
    return null;
  }

  async function handleCandidate(resumeId, body) {
    if (!body || !['read', 'apply', 'discard'].includes(body.action) ||
        (body.action !== 'read' && typeof body.candidateId !== 'string')) fail(400, 'Choose a candidate action.');

    if (body.action === 'read') {
      const item = await library.lookup(resumeId);
      if (item?.kind !== 'draft') return { candidate: null };
      return { candidate: await readCandidate(item, await scopedService(item.workspace)) };
    }

    return inWorkspace(resumeId, async (item, workspace) => {
      if (item?.kind !== 'draft' || !item.canLoad) fail(409, 'This draft is no longer editable.');
      const tailor = await scopedService(workspace);
      const { candidateId } = body;
      if (body.action === 'discard') return reviewStore.remove(resumeId, candidateId).then(() => ({ candidate: null }));
      return reviewStore.use(resumeId, async (entry, remove) => {
        const existing = await tailor.getTailoredDetails(item.folderSlug);
        const saved = publishedReview(existing, candidateId);
        if (saved) {
          if (entry?.id === candidateId) await remove();
          return { candidate: entry?.id !== candidateId ? publicCandidate(entry) : null,
            draft: presentDraft(existing, workspace), revision: { ...saved, ...archivedFiles(resumeId, { pdf: true, tex: true }, saved.version) } };
        }
        if (entry?.id !== candidateId) throw reviewError('This candidate is unavailable.', 'RESUME_REVIEW_NOT_FOUND', 404);
        if (entry.review?.kind === 'job-gaps') {
          checkGapReview(item, entry, existing);
          if (body.confirmJobHash !== entry.review.jobHash || body.confirmPdfHash !== entry.pdfHash || body.pageTarget !== undefined) {
            throw reviewError('Open the PDF and confirm in the side panel with the same job description.', 'RESUME_VERSION_CONFLICT');
          }
        }
        if (entry.basePageTarget !== undefined && entry.basePageTarget !== existing?.pageTarget) {
          throw reviewError('The page target changed. Review a new candidate before applying.', 'RESUME_VERSION_CONFLICT');
        }
        if (body.pageTarget !== undefined && (entry.mode !== 'manual' || !Number.isSafeInteger(body.pageTarget) ||
            body.pageTarget < 1)) fail(400, 'Choose a valid manual page target.');
        const base = await candidateBase(item, entry);
        async function checkExperience() {
          if (entry.review?.kind === 'job-gaps') checkGapReview(item, entry, await tailor.getTailoredDetails(item.folderSlug));
          if (!entry.evidenceHash && !entry.applied) return;
          const master = await readExperienceMaster(resumeId, item.masterFilename);
          if (entry.evidenceHash && reviewFingerprint(0, master.masterTex) !== entry.evidenceHash) {
            throw reviewError('The master resume changed. Review a new candidate before applying.', 'RESUME_VERSION_CONFLICT');
          }
          if (entry.applied) {
            const entries = await experienceLibrary.confirmed(master.masterPath).catch(() => []);
            if (createHash('sha256').update(master.masterTex).digest('hex') !== entry.applied.masterFingerprint ||
                !entries.some((experience) => matchesSavedExperience(experience, entry.applied))) {
              throw reviewError('The saved experience changed. Render the candidate again.', 'RENDER_STALE');
            }
          }
        }
        const result = await tailor.saveManualRevision({ folderSlug: item.folderSlug, masterFilename: item.masterFilename,
          base, rendered: { ...reviewStore.rendered(entry), changeSummary: entry.changeSummary }, checkExperience,
          candidateId, pageTarget: body.pageTarget ?? (entry.mode === 'manual' ? existing?.pageTarget : entry.pageTarget), mode: entry.mode,
          retainedReview: {
            editOutcomes: entry.review?.outcomes,
            ...(Array.isArray(entry.matchedKeywords) && { matchedKeywords: entry.matchedKeywords }),
            ...(Array.isArray(entry.missingKeywords) && { missingKeywords: entry.missingKeywords }),
            ...(entry.jobDescription && { jobDescription: entry.jobDescription }),
            ...(entry.sourceUrl && { sourceUrl: entry.sourceUrl }),
            ...(entry.companyName && { companyName: entry.companyName }),
            ...(entry.jobTitle && { jobTitle: entry.jobTitle }),
          } });
        await remove().catch(() => {});
        const draft = presentDraft(result, workspace);
        return { candidate: null, draft, revision: draft.revisions.find(({ version }) => version === draft.activeVersion) };
      });
    });
  }

  async function runJob(pathname, body, options) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid resume request.');
    return inWorkspace(body.resumeId, async (selectedItem, workspace) => {
      let item = selectedItem;
      if (body.resumeId && (!item?.canLoad || !['draft', 'master'].includes(item.kind))) {
        fail(409, 'The selected resume source is unavailable. Load it again from Resumes.');
      }
      if (!item && !body.folderSlug && config.resumeMasterFilename &&
          !listMasterResumes(config.resumeRepoDir).some(({ filename }) => filename === config.resumeMasterFilename)) {
        fail(409, 'The active master is unavailable. Choose another resume.');
      }
      const tailor = item ? await scopedService(workspace) : service;
      let existing = options.durable && item?.kind === 'draft' ? await tailor.getTailoredDetails(item.folderSlug) : null;
      if (options.durable && pathname === '/api/tailor' && item?.kind !== 'draft' && body.sourceUrl) {
        const { items } = await library.list();
        // A job board may replace the selected posting without changing the URL.
        const posting = { ...resolveJobIdentity(body), jobDescription: body.jobDescription };
        const matches = items.filter((entry) => entry.kind === 'draft' && entry.canLoad && entry.sourceUrl === body.sourceUrl);
        for (const match of matches) {
          const candidate = await library.lookup(match.id);
          if (candidate?.workspace === workspace && (!item || candidate.masterFilename === item.masterFilename)) {
            const details = await tailor.getTailoredDetails(candidate.folderSlug);
            if (!sameJobPosting(posting, details)) continue;
            item = candidate;
            existing = details;
            break;
          }
        }
      }
      const request = item ? { ...body, resumeId: item.id, masterResume: item.masterFilename,
        folderSlug: item.kind === 'draft' ? item.folderSlug : '' } : body;
      if (existing && options.durable && pathname !== '/api/chat') {
        const pending = await readCandidate(item, tailor, existing);
        if (pending && pending.id !== body.replacesCandidateId) {
          const error = reviewError('Review or discard the current candidate before regenerating.', 'RESUME_REVIEW_EXISTS');
          error.pendingCandidate = { id: pending.id, resumeId: pending.resumeId };
          throw error;
        }
      }
      const method = options.durable && pathname === '/api/tailor' && item?.kind === 'draft'
        ? 'runRegenerateJob' : TAILOR_METHODS[pathname];
      if (method === 'runRegenerateJob' && pathname === '/api/tailor') {
        request.mode = 'fresh';
        request.feedback = body.userPrompt || 'Tailor this resume to the current job.';
      }
      return tailor[method](request, {
        signal: options.signal,
        durable: options.durable,
        stageCandidate: options.durable && item?.kind === 'draft' ? async (candidate) => {
          await candidateBase(item, candidate);
          options.signal?.throwIfAborted();
          return reviewStore.stage(item.id, { ...candidate, candidateId: body.runId,
            replacesId: body.replacesCandidateId, sourceUrl: item.sourceUrl || '', basePageTarget: existing?.pageTarget });
        } : null,
        emit: (event, payload) => options.emit(event, event === 'done' ? presentDraft(payload, workspace) : payload),
      });
    });
  }

  async function assertPendingBinding(pending) {
    if (pending.resumeId) {
      const item = await library.lookup(pending.resumeId);
      if (!item?.canLoad || !['draft', 'master'].includes(item.kind) ||
          item.workspace !== pending.workspace || item.masterFilename !== pending.masterFilename) {
        fail(409, 'The selected resume source changed or is unavailable. Send your edit request again.');
      }
      return;
    }
    const activeWorkspace = await fs.realpath(config.resumeRepoDir).catch(() => path.resolve(config.resumeRepoDir));
    if (activeWorkspace !== pending.workspace ||
        (config.resumeMasterFilename && config.resumeMasterFilename !== pending.masterFilename)) {
      fail(409, 'The active resume workspace or master changed. Send your edit request again.');
    }
  }

  async function confirmPendingEdit(body, options = {}) {
    const pending = peekPendingEdit(service.registry, body, { mode: 'confirm' });
    return withWorkspaceLock(pending.workspace, async () => {
      if (!pending.isCached) await assertPendingBinding(pending);
      const tailor = await scopedService(pending.workspace);
      const response = await tailor.confirmStructuredEdit(body, options);
      if (response?.ok && response.result) {
        const presented = presentDraft(response.result, pending.workspace);
        const pinned = presented?.revisions?.find((entry) => entry.version === presented.activeVersion);
        if (pinned?.pdfUrl) {
          presented.downloadUrl = pinned.pdfUrl;
          presented.tailoredDownloadUrl = pinned.pdfUrl;
        }
        if (pinned?.texUrl) presented.texUrl = pinned.texUrl;
        return { ...response, result: presented };
      }
      return response;
    });
  }

  async function previewPendingEdit(body, options = {}) {
    const pending = peekPendingEdit(service.registry, body, { mode: 'preview' });
    return withWorkspaceLock(pending.workspace, async () => {
      await assertPendingBinding(pending);
      const tailor = await scopedService(pending.workspace);
      return tailor.previewStructuredEdit(body, options);
    });
  }

  function discardPendingEditRoute(body) {
    return discardPendingEdit(service.registry, body);
  }

  return { handle, runJob, recoverRunResult, confirmPendingEdit, previewPendingEdit, discardPendingEdit: discardPendingEditRoute, readExperienceMaster, probeEditor: editor.probe, disposeEditor: editor.dispose, withLibraryMutation: exclusive,
    library, inWorkspace, scopedService, openAsset,
    importResume: (body) => exclusive(() => importResume(body)),
    restoreRevision: (slug, version) => exclusive(() => service.restoreRevision(slug, version)) };
}

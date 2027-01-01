import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeLocalRecord } from './review-store.mjs';

const RUN_ID_RE = /^int_[a-f0-9-]{8,80}$/i;
const APPROVAL_ID_RE = /^apr_[a-f0-9-]{8,80}$/i;
const HEX_64_RE = /^[a-f0-9]{64}$/;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_TEX_BYTES = 512 * 1024;

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function integrationError(message, code = 'INTEGRATION_ERROR', statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { code, statusCode, ...extra });
}

async function readJsonIfExists(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function createIntegrationStore(dataDir, { recoverPublication } = {}) {
  const runsDir = path.join(dataDir, 'integration-runs');
  const approvalsDir = path.join(dataDir, 'integration-approvals');
  const idempotencyDir = path.join(dataDir, 'integration-idempotency');
  const cacheDir = path.join(dataDir, 'integration-cache');
  const writes = new Map();

  function serialized(key, task) {
    const queued = (writes.get(key) || Promise.resolve()).catch(() => {}).then(task);
    writes.set(key, queued);
    return queued.finally(() => {
      if (writes.get(key) === queued) writes.delete(key);
    });
  }

  function runFile(runId) {
    if (!RUN_ID_RE.test(String(runId || ''))) {
      throw integrationError('Invalid integration run ID.', 'INVALID_RUN_ID', 400);
    }
    return path.join(runsDir, `${runId}.json`);
  }

  function approvalFile(approvalId) {
    if (!APPROVAL_ID_RE.test(String(approvalId || ''))) {
      throw integrationError('Invalid approval ID.', 'INVALID_APPROVAL_ID', 400);
    }
    return path.join(approvalsDir, `${approvalId}.json`);
  }

  function idempotencyFile(tokenId, key) {
    const digest = sha256Hex(`${tokenId}\0${key}`);
    return path.join(idempotencyDir, `${digest}.json`);
  }

  function cacheFile(cacheFingerprint) {
    if (!HEX_64_RE.test(String(cacheFingerprint || ''))) {
      throw integrationError('Invalid cache fingerprint.', 'INVALID_CACHE_KEY', 400);
    }
    return path.join(cacheDir, `${cacheFingerprint}.json`);
  }

  async function reserveIdempotency({ tokenId, key, requestHash, runId }, admit) {
    const file = idempotencyFile(tokenId, key);
    // Keep retries behind admission until the run is durable and registered in
    // the queue. Waiting for the model happens outside this critical section.
    return serialized(file, async () => {
      const existing = await readJsonIfExists(file);
      const run = existing && await readRun(existing.runId);
      if (run) {
        if (existing.requestHash !== requestHash || run.requestHash !== requestHash || run.tokenId !== tokenId) {
          throw integrationError(
            'Idempotency key was already used with different request inputs.',
            'IDEMPOTENCY_KEY_CONFLICT',
            409,
          );
        }
        return run;
      }

      // A crash between writing the reservation and saving the run leaves no
      // admitted work. Atomically replace that dangling reservation on retry.
      await writeLocalRecord(file, { tokenId, key, requestHash, runId, createdAt: new Date().toISOString() });
      try {
        return await admit();
      } catch (error) {
        if (!await readRun(runId)) await fs.rm(file, { force: true });
        throw error;
      }
    });
  }

  async function saveRun(record) {
    const file = runFile(record.runId);
    const next = { ...record, updatedAt: new Date().toISOString() };
    await serialized(`run:${record.runId}`, () => writeLocalRecord(file, next));
    return next;
  }

  async function updateRun(runId, mutate) {
    const file = runFile(runId);
    return serialized(`run:${runId}`, async () => {
      const current = await readJsonIfExists(file);
      if (!current) return null;
      const next = { ...(await mutate(current)), updatedAt: new Date().toISOString() };
      await writeLocalRecord(file, next);
      return next;
    });
  }

  async function readRun(runId) {
    return readJsonIfExists(runFile(runId));
  }

  async function listRuns() {
    let files;
    try {
      files = await fs.readdir(runsDir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const items = [];
    for (const name of files) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const record = await readJsonIfExists(path.join(runsDir, name)).catch(() => null);
      if (record?.runId) items.push(record);
    }
    return items.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  }

  function verifyApprovalPayload(entry) {
    if (!entry || typeof entry !== 'object') {
      throw integrationError('Staged approval record is missing.', 'APPROVAL_NOT_FOUND', 404);
    }
    if (typeof entry.latex !== 'string' || Buffer.byteLength(entry.latex) > MAX_TEX_BYTES ||
        sha256Hex(entry.latex) !== entry.latexHash) {
      throw integrationError('Staged approval LaTeX failed integrity check.', 'APPROVAL_CORRUPTED', 500);
    }
    if (typeof entry.pdfBase64 !== 'string') {
      throw integrationError('Staged approval PDF is missing.', 'APPROVAL_CORRUPTED', 500);
    }
    const pdfBytes = Buffer.from(entry.pdfBase64, 'base64');
    if (pdfBytes.length === 0 || pdfBytes.length > MAX_PDF_BYTES ||
        pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-' ||
        sha256Hex(pdfBytes) !== entry.pdfSha256) {
      throw integrationError('Staged approval PDF failed integrity check.', 'APPROVAL_CORRUPTED', 500);
    }
    return { latex: entry.latex, pdfBytes };
  }

  function approvalRecord(entry) {
    const record = { ...entry, updatedAt: new Date().toISOString() };
    delete record.masterSource;
    delete record.pdfBytes;
    if (record.status !== 'pending') {
      for (const field of ['latex', 'pdfBase64', 'jobDescription', 'experience', 'publicationStarted']) {
        delete record[field];
      }
    }
    return record;
  }

  async function saveApproval(entry) {
    const approvalId = entry.approvalId || `apr_${randomUUID().replace(/-/g, '')}`;
    const pdfBytes = Buffer.isBuffer(entry.pdfBytes) ? entry.pdfBytes : Buffer.from(entry.pdfBase64 || '', 'base64');
    if (pdfBytes.length === 0 || pdfBytes.length > MAX_PDF_BYTES || pdfBytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw integrationError('Rendered PDF failed validation before staging.', 'INVALID_PDF_ARTIFACT', 422);
    }
    const latex = String(entry.latex || '');
    if (!latex || Buffer.byteLength(latex) > MAX_TEX_BYTES) {
      throw integrationError('Rendered LaTeX failed validation before staging.', 'INVALID_TEX_ARTIFACT', 422);
    }
    const record = approvalRecord({
      ...entry,
      approvalId,
      status: entry.status || 'pending',
      createdAt: entry.createdAt || new Date().toISOString(),
      publicationStarted: false,
      latex,
      latexHash: sha256Hex(latex),
      pdfBase64: pdfBytes.toString('base64'),
      pdfSha256: sha256Hex(pdfBytes),
      pdfSizeBytes: pdfBytes.length,
    });
    await serialized(`approval:${approvalId.toLowerCase()}`, () => writeLocalRecord(approvalFile(approvalId), record));
    return record;
  }

  async function readApproval(approvalId) {
    const entry = await readJsonIfExists(approvalFile(approvalId));
    // The active publisher owns reconciliation until it releases this lock.
    if (writes.has(`approval:${approvalId.toLowerCase()}`)) return entry;
    return entry?.masterSource !== undefined || (entry?.status === 'pending' && entry.publicationStarted !== false)
      ? updateApproval(approvalId) : entry;
  }

  // Serialize the entire decision, including archive publication, not just the
  // final write. A crash after publication leaves a marker for reconciliation.
  async function updateApproval(approvalId, mutate) {
    const file = approvalFile(approvalId);
    return serialized(`approval:${approvalId.toLowerCase()}`, async () => {
      let current = await readJsonIfExists(file);
      if (!current) return null;
      const persist = async (entry) => {
        const next = approvalRecord(entry);
        await writeLocalRecord(file, next);
        current = next;
        return next;
      };
      // Older pending records predate the publication marker.
      if (current.status === 'pending' && current.publicationStarted !== false && recoverPublication) {
        await persist(await recoverPublication(current));
      } else if (current.masterSource !== undefined) {
        await persist(current);
      }
      if (!mutate) return current;
      if (current.status !== 'pending') return null;
      const markPublishing = () => persist({ ...current, publicationStarted: true });
      return persist(await mutate(current, markPublishing));
    });
  }

  async function listApprovals({ status = 'pending' } = {}) {
    let files;
    try {
      files = await fs.readdir(approvalsDir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const items = [];
    for (const name of files) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const id = name.slice(0, -5);
      if (!APPROVAL_ID_RE.test(id)) continue;
      const record = await readApproval(id);
      if (!record?.approvalId) continue;
      if (status && record.status !== status) continue;
      items.push(record);
    }
    return items.sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  }

  async function supersedeMatchingPendingApprovals({ workspace, targetResumeId, cacheFingerprint, replacedByRunId, excludeApprovalId }) {
    const pending = await listApprovals({ status: 'pending' });
    const superseded = [];
    for (const entry of pending) {
      if (entry.approvalId === excludeApprovalId) continue;
      const sameTarget = targetResumeId && entry.targetResumeId && entry.targetResumeId === targetResumeId;
      const sameCache = !targetResumeId && !entry.targetResumeId && entry.workspace === workspace && entry.cacheFingerprint === cacheFingerprint;
      if (!sameTarget && !sameCache) continue;
      const updated = await updateApproval(entry.approvalId, (current) => ({
        ...current,
        status: 'superseded',
        supersededAt: new Date().toISOString(),
        supersededByRunId: replacedByRunId,
      }));
      if (updated?.status !== 'superseded' || updated.supersededByRunId !== replacedByRunId) continue;
      if (entry.integrationRunId) {
        await updateRun(entry.integrationRunId, (current) => {
          if (current.state !== 'needs_review') return current;
          return {
            ...current,
            state: 'superseded',
            supersededByRunId: replacedByRunId,
            completedAt: new Date().toISOString(),
          };
        });
      }
      superseded.push(entry.approvalId);
    }
    return superseded;
  }

  async function recordCacheEntry(cacheFingerprint, entry) {
    const file = cacheFile(cacheFingerprint);
    return serialized(`cache:${cacheFingerprint}`, async () => {
      const current = (await readJsonIfExists(file)) || { cacheFingerprint, entries: [] };
      const filtered = (Array.isArray(current.entries) ? current.entries : []).filter(
        (item) => !(item.resumeId === entry.resumeId && item.version === entry.version),
      );
      filtered.unshift({ ...entry, cachedAt: new Date().toISOString() });
      const next = { cacheFingerprint, entries: filtered.slice(0, 16) };
      await writeLocalRecord(file, next);
      return next;
    });
  }

  async function listCacheEntries(cacheFingerprint) {
    const record = await readJsonIfExists(cacheFile(cacheFingerprint));
    return Array.isArray(record?.entries) ? record.entries : [];
  }

  return {
    newRunId: () => `int_${randomUUID().replace(/-/g, '')}`,
    reserveIdempotency,
    saveRun,
    updateRun,
    readRun,
    listRuns,
    saveApproval,
    readApproval,
    updateApproval,
    listApprovals,
    verifyApprovalPayload,
    supersedeMatchingPendingApprovals,
    recordCacheEntry,
    listCacheEntries,
  };
}

import { createHash, randomBytes } from 'node:crypto';

const CONFIRM_TTL_MS = 15 * 60_000;
const MAX_PENDING_EDITS = 128;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const SESSION_KEY = /^[a-z0-9_-]{8,100}$/i;
const CONFIRM_TOKEN = /^[a-z0-9_-]{32}$/i;
const pendingByRegistry = new WeakMap();

export function confirmEditUnavailable(message = 'This edit preview expired or the resume changed. Send your edit request again.') {
  return Object.assign(new Error(message), {
    code: 'RESUME_CONFIRM_UNAVAILABLE',
    statusCode: 409,
  });
}

function supersededPreview() {
  return Object.assign(new Error('This preview was replaced. Use the latest card for this edit.'), {
    code: 'RESUME_PREVIEW_SUPERSEDED',
    statusCode: 409,
  });
}

function prunePending(entries, now) {
  for (const [token, entry] of entries) {
    if (entry.expiresAt <= now && !entry.pending) entries.delete(token);
  }
}

export function hasPendingDraftEdit(registry, item) {
  const entries = pendingByRegistry.get(registry);
  if (!entries) return false;
  prunePending(entries, Date.now());
  for (const { payload } of entries.values()) {
    if (payload?.workspace === item.workspace && payload.folderSlug === item.folderSlug &&
        payload.baseVersion === (item.activeVersion ?? item.versions.at(-1)?.version ?? 1)) return true;
  }
  return false;
}

function cacheBytes(entries) {
  let total = 0;
  for (const entry of entries.values()) total += entry.size || 0;
  return total;
}

export function hashSnapshot(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

export function issuePendingEditToken(registry, {
  sessionKey,
  resumeId = '',
  workspace = '',
  folderSlug = '',
  baseVersion = 0,
  masterFilename,
  masterHash,
  draftHash = '',
  operations,
  approved = [],
  outcomes,
  userMessage,
  companyName,
  jobTitle,
  sourceUrl,
  jobDescription,
  prepared,
  payload,
  evidenceScope = null,
  scopeFields = null,
  receipt = null,
  overflowOnly = false,
  shortenTargets = [],
  extraShortens = [],
  agentMeta,
}) {
  if (!registry || typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey) ||
      typeof workspace !== 'string' || !workspace ||
      !Array.isArray(operations) || !operations.length || typeof masterFilename !== 'string') {
    return '';
  }
  let entrySize = 0;
  if (!overflowOnly) {
    if (!receipt || typeof receipt.compiledTex !== 'string' || !Buffer.isBuffer(receipt.compiledPdf) ||
        !receipt.compiledPdf.length || receipt.compiledPdf.length > MAX_PDF_BYTES ||
        receipt.compiledPdf.subarray(0, 5).toString() !== '%PDF-') {
      return '';
    }
    entrySize = receipt.compiledPdf.length + Buffer.byteLength(receipt.compiledTex, 'utf8');
  }
  let entries = pendingByRegistry.get(registry);
  if (!entries) pendingByRegistry.set(registry, entries = new Map());
  const now = Date.now();
  prunePending(entries, now);
  while (entries.size >= MAX_PENDING_EDITS || cacheBytes(entries) + entrySize > MAX_CACHE_BYTES) {
    const evictable = [...entries].find(([, entry]) => !entry.pending);
    if (!evictable) return '';
    entries.delete(evictable[0]);
  }
  const token = randomBytes(24).toString('base64url');
  entries.set(token, {
    sessionKey,
    workspace,
    resumeId,
    masterFilename,
    overflowOnly: Boolean(overflowOnly),
    size: entrySize,
    expiresAt: now + CONFIRM_TTL_MS,
    payload: {
      resumeId,
      workspace,
      folderSlug,
      baseVersion,
      masterFilename,
      masterHash,
      draftHash,
      operations,
      approved,
      outcomes,
      userMessage,
      companyName,
      jobTitle,
      sourceUrl,
      jobDescription,
      prepared,
      payload,
      evidenceScope,
      scopeFields,
      receipt: overflowOnly ? null : receipt,
      overflowOnly: Boolean(overflowOnly),
      shortenTargets: Array.isArray(shortenTargets) ? shortenTargets : [],
      extraShortens: Array.isArray(extraShortens) ? extraShortens : [],
      agentMeta,
    },
  });
  return token;
}

function validateTokenAndSession(body, allowedKeys) {
  const { token, sessionKey } = body || {};
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => !allowedKeys.has(key)) ||
      typeof token !== 'string' || !CONFIRM_TOKEN.test(token) ||
      typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey)) {
    throw confirmEditUnavailable();
  }
  return { token, sessionKey };
}

export function invalidEditPreview(message) {
  return Object.assign(new Error(message), { code: 'INVALID_EDIT_PREVIEW', statusCode: 422 });
}

function validateSelectedIds(raw) {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.length > 12 ||
      raw.some((id) => typeof id !== 'string' || !id.trim() || id.length > 64)) {
    throw confirmEditUnavailable('Invalid edit selection.');
  }
  return [...new Set(raw)];
}

function validateConfirmBody(body) {
  const { token, sessionKey } = validateTokenAndSession(body, new Set(['token', 'sessionKey', 'selectedOperationIds']));
  const selectedOperationIds = validateSelectedIds(body.selectedOperationIds);
  return { token, sessionKey, selectedOperationIds };
}

function validatePreviewBody(body) {
  const { token, sessionKey } = validateTokenAndSession(
    body,
    new Set(['token', 'sessionKey', 'edits', 'extraShortens', 'selectedOperationIds', 'repreviewOnLatest']),
  );
  const selectedOperationIds = validateSelectedIds(body.selectedOperationIds);
  const edits = [];
  if (body.edits !== undefined) {
    if (!Array.isArray(body.edits) || body.edits.length > 12) {
      throw invalidEditPreview('Select up to 12 changes to edit.');
    }
    for (const item of body.edits) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          typeof item.operationId !== 'string' || !item.operationId.trim() || item.operationId.length > 64 ||
          typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1200) {
        throw invalidEditPreview('Enter 1 to 1200 characters for each edited bullet.');
      }
      edits.push({ operationId: item.operationId.trim(), text: item.text.trim() });
    }
  }
  const extraShortens = [];
  if (body.extraShortens !== undefined) {
    if (!Array.isArray(body.extraShortens) || body.extraShortens.length > 8) {
      throw invalidEditPreview('Select up to 8 other bullets to shorten.');
    }
    for (const item of body.extraShortens) {
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          typeof item.targetId !== 'string' || !item.targetId.trim() || item.targetId.length > 80 ||
          typeof item.text !== 'string' || !item.text.trim() || item.text.length > 1200) {
        throw invalidEditPreview('Enter 1 to 1200 characters for each shortened bullet.');
      }
      extraShortens.push({ targetId: item.targetId.trim(), text: item.text.trim() });
    }
  }
  const repreviewOnLatest = Boolean(body.repreviewOnLatest);
  return { token, sessionKey, edits, extraShortens, selectedOperationIds, repreviewOnLatest };
}

function replayedPreview(entries, entry, request) {
  if (entry.previewRequestHash !== hashSnapshot(JSON.stringify(request))) return null;
  const next = entries.get(entry.successor);
  if (!next || next.expiresAt <= Date.now()) return null;
  return next.previewResponse || null;
}

export function peekPendingEdit(registry, body, { mode = 'confirm' } = {}) {
  const validated = mode === 'preview'
    ? validatePreviewBody(body)
    : mode === 'discard'
      ? validateTokenAndSession(body, new Set(['token', 'sessionKey']))
      : validateConfirmBody(body);
  const { token, sessionKey } = validated;
  const entries = pendingByRegistry.get(registry);
  if (!entries) throw confirmEditUnavailable();
  const now = Date.now();
  prunePending(entries, now);
  const entry = entries.get(token);
  if (!entry || entry.sessionKey !== sessionKey || entry.expiresAt <= now) {
    throw confirmEditUnavailable();
  }
  if (entry.superseded && (mode !== 'preview' || !replayedPreview(entries, entry, validated))) throw supersededPreview();
  return {
    resumeId: entry.resumeId || '',
    workspace: entry.workspace,
    masterFilename: entry.masterFilename,
    folderSlug: entry.payload?.folderSlug || entry.result?.result?.folderSlug || '',
    isCached: Boolean(entry.result),
    overflowOnly: Boolean(entry.overflowOnly),
  };
}

export function discardPendingEdit(registry, body) {
  const { token, sessionKey } = validateTokenAndSession(body, new Set(['token', 'sessionKey']));
  const entries = pendingByRegistry.get(registry);
  if (!entries) return { ok: true, discarded: false };
  const entry = entries.get(token);
  if (!entry || entry.sessionKey !== sessionKey || entry.superseded) return { ok: true, discarded: false };
  if (entry.pending) {
    throw Object.assign(new Error('An apply operation is already running for this edit.'), {
      code: 'WORKSPACE_BUSY',
      statusCode: 409,
    });
  }
  entries.delete(token);
  return { ok: true, discarded: true };
}

export async function runPendingEditPreview(registry, body, executor) {
  const validated = validatePreviewBody(body);
  const { token, sessionKey } = validated;
  const entries = pendingByRegistry.get(registry);
  if (!entries) throw confirmEditUnavailable();
  const now = Date.now();
  prunePending(entries, now);
  const entry = entries.get(token);
  if (entry?.sessionKey === sessionKey && entry.superseded) {
    const replay = replayedPreview(entries, entry, validated);
    if (replay) return replay;
    throw supersededPreview();
  }
  if (!entry || entry.sessionKey !== sessionKey || entry.expiresAt <= now || entry.result || !entry.payload) {
    throw confirmEditUnavailable();
  }
  if (entry.pending) {
    throw Object.assign(new Error('Wait for the current edit operation to finish.'), {
      code: 'WORKSPACE_BUSY',
      statusCode: 409,
    });
  }
  entry.pending = Promise.resolve().then(() => executor(entry.payload, validated));
  try {
    const outcome = await entry.pending;
    if (!outcome?.updatedPayload) return outcome?.response;
    // Replace the receipt atomically. A window displaying the previous wording
    // must not be able to publish bytes compiled for the new preview.
    const previousSize = entry.size;
    entry.size = 0;
    const successor = issuePendingEditToken(registry, { ...outcome.updatedPayload, sessionKey });
    if (!successor) {
      entry.size = previousSize;
      throw confirmEditUnavailable('Could not cache the updated preview. Try again.');
    }
    const response = { ...outcome.response, confirmToken: successor };
    entries.get(successor).previewResponse = response;
    entry.superseded = true;
    entry.successor = successor;
    entry.previewRequestHash = hashSnapshot(JSON.stringify(validated));
    delete entry.previewResponse;
    delete entry.payload;
    return response;
  } finally {
    delete entry.pending;
  }
}

export async function runPendingEditConfirmation(registry, body, executor) {
  const validated = validateConfirmBody(body);
  const { token, sessionKey } = validated;
  const entries = pendingByRegistry.get(registry);
  if (!entries) throw confirmEditUnavailable();
  const now = Date.now();
  prunePending(entries, now);
  const entry = entries.get(token);
  if (!entry || entry.sessionKey !== sessionKey || entry.expiresAt <= now) {
    throw confirmEditUnavailable();
  }
  if (entry.superseded) throw supersededPreview();
  const allIds = entry.allIds || entry.payload?.approved.map((item) => item.operationId) || [];
  const selection = [...(validated.selectedOperationIds || allIds)].sort().join(',');
  if (entry.pending || entry.result) {
    if (selection !== entry.selection) throw supersededPreview();
    return entry.pending || entry.result;
  }
  if (!entry.payload) throw confirmEditUnavailable();
  if (entry.payload.overflowOnly) {
    throw confirmEditUnavailable('This edit still overflows one page. Shorten the wording and re-preview before applying.');
  }

  entry.selection = selection;
  entry.allIds = allIds;
  entry.pending = Promise.resolve().then(() => executor(entry.payload, validated));
  try {
    const result = await entry.pending;
    if (result?.ok) {
      entry.result = result;
      delete entry.previewResponse;
      entry.size = 0;
      delete entry.payload;
    } else if (result?.clarify) {
      entry.size = 0;
      delete entry.payload;
    }
    return result;
  } finally {
    delete entry.pending;
  }
}

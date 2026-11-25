import { createHash, randomBytes } from 'node:crypto';

const CONFIRM_TTL_MS = 15 * 60_000;
const MAX_PENDING_EDITS = 128;
const SESSION_KEY = /^[a-z0-9_-]{8,100}$/i;
const CONFIRM_TOKEN = /^[a-z0-9_-]{32}$/i;
const pendingByRegistry = new WeakMap();

export function confirmEditUnavailable() {
  return Object.assign(new Error('This edit preview expired or the resume changed. Send your edit request again.'), {
    code: 'RESUME_CONFIRM_UNAVAILABLE',
    statusCode: 409,
  });
}

function prunePending(entries, now) {
  for (const [token, entry] of entries) {
    if (entry.expiresAt <= now && !entry.pending) entries.delete(token);
  }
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
  outcomes,
  userMessage,
  companyName,
  jobTitle,
  sourceUrl,
  jobDescription,
  prepared,
  payload,
  agentMeta,
}) {
  if (!registry || typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey) ||
      typeof workspace !== 'string' || !workspace ||
      !Array.isArray(operations) || !operations.length || typeof masterFilename !== 'string') {
    return '';
  }
  let entries = pendingByRegistry.get(registry);
  if (!entries) pendingByRegistry.set(registry, entries = new Map());
  const now = Date.now();
  prunePending(entries, now);
  if (entries.size >= MAX_PENDING_EDITS) {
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
      outcomes,
      userMessage,
      companyName,
      jobTitle,
      sourceUrl,
      jobDescription,
      prepared,
      payload,
      agentMeta,
    },
  });
  return token;
}

function validateConfirmBody(body) {
  const { token, sessionKey } = body || {};
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'token' && key !== 'sessionKey') ||
      typeof token !== 'string' || !CONFIRM_TOKEN.test(token) ||
      typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey)) {
    throw confirmEditUnavailable();
  }
  return { token, sessionKey };
}

export function peekPendingEdit(registry, body) {
  const { token, sessionKey } = validateConfirmBody(body);
  const entries = pendingByRegistry.get(registry);
  if (!entries) throw confirmEditUnavailable();
  const now = Date.now();
  prunePending(entries, now);
  const entry = entries.get(token);
  if (!entry || entry.sessionKey !== sessionKey || entry.expiresAt <= now) {
    throw confirmEditUnavailable();
  }
  return {
    resumeId: entry.resumeId || '',
    workspace: entry.workspace,
    masterFilename: entry.masterFilename,
    folderSlug: entry.payload?.folderSlug || entry.result?.result?.folderSlug || '',
    isCached: Boolean(entry.result),
  };
}

export async function runPendingEditConfirmation(registry, body, executor) {
  const { token, sessionKey } = validateConfirmBody(body);
  const entries = pendingByRegistry.get(registry);
  if (!entries) throw confirmEditUnavailable();
  const now = Date.now();
  prunePending(entries, now);
  const entry = entries.get(token);
  if (!entry || entry.sessionKey !== sessionKey || entry.expiresAt <= now) {
    throw confirmEditUnavailable();
  }
  if (entry.pending) return entry.pending;
  if (entry.result) return entry.result;
  if (!entry.payload) throw confirmEditUnavailable();

  entry.pending = Promise.resolve().then(() => executor(entry.payload));
  try {
    const result = await entry.pending;
    if (result?.ok) {
      entry.result = result;
      delete entry.payload;
    } else if (result?.clarify) {
      delete entry.payload;
    }
    return result;
  } finally {
    delete entry.pending;
  }
}

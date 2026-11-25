import { normalizeServerUrl } from '../settings-store.js';

const JOB_PREFIX = 'sidebarJobSession:';
const WINDOW_PREFIX = 'sidebarWindowSession:';
const LEGACY_KEY = 'activeSidebarSession';
const SIDEBAR_LOCK = 'paint-it-black-sidebar-sessions';

const jobKey = (url) => JOB_PREFIX + url;
const windowKey = (id) => id === null ? LEGACY_KEY : WINDOW_PREFIX + id;
export const pendingSelectionKey = (id) => id == null ? 'pendingSelection' : 'pendingSelection:' + id;
export const RESUME_REVISION_COMMITTED_KEY = 'resumeRevisionCommitted';

export function activeDraftVersion(result) {
  return result?.activeVersion || (Array.isArray(result?.revisions) ? result.revisions.at(-1)?.version : null) || 1;
}

function latestDraftVersion(result) {
  const revisions = Array.isArray(result.revisions) ? result.revisions : [];
  return revisions.reduce((latest, revision) => Math.max(latest, Number(revision?.version) || 0), activeDraftVersion(result));
}

export function compareDraftRevisions(left, right) {
  return latestDraftVersion(left) - latestDraftVersion(right) ||
    (Date.parse(left.updatedAt) || 0) - (Date.parse(right.updatedAt) || 0);
}

export function updatedResumeDraft(session, update, { refresh = false } = {}) {
  const { lastResult: previous, resumeId, resumeServerUrl, viewingVersion } = session;
  const { result: next, serverUrl } = update;
  if (!previous || !next || !update.resumeId || previous.resumeId !== update.resumeId ||
      next.resumeId !== update.resumeId || (resumeId && resumeId !== update.resumeId) ||
      !resumeServerUrl || !serverUrl || normalizeServerUrl(resumeServerUrl) !== normalizeServerUrl(serverUrl)) return null;

  // A save creates a snapshot. A restore preserves the snapshots and changes the
  // active version, so a read-only refresh can also advance the metadata timestamp.
  const order = compareDraftRevisions(next, previous);
  if (order < 0 || (!refresh && latestDraftVersion(next) <= latestDraftVersion(previous))) return null;

  const previousActive = activeDraftVersion(previous);
  const nextActive = activeDraftVersion(next);
  const selected = viewingVersion && viewingVersion !== previousActive &&
    Array.isArray(next.revisions) && next.revisions.some(({ version }) => version === viewingVersion)
      ? viewingVersion : nextActive;
  return { lastResult: next, viewingVersion: selected };
}

async function updateStoredSessions(update) {
  return navigator.locks.request(SIDEBAR_LOCK, async () => {
    const stored = await chrome.storage.session.get(null);
    const updates = {};
    for (const [key, entry] of Object.entries(stored)) {
      if (!key.startsWith(JOB_PREFIX) && !key.startsWith(WINDOW_PREFIX) && key !== LEGACY_KEY) continue;
      const session = entry?.session || (key === LEGACY_KEY ? entry : null);
      if (!session) continue;
      const next = update(session);
      if (next) updates[key] = entry.session ? { ...entry, session: next } : next;
    }
    if (Object.keys(updates).length) await chrome.storage.session.set(updates);
  });
}

export function applyResumeRevisionCommitToSessions(update) {
  return updateStoredSessions((session) => {
    const draft = updatedResumeDraft(session, update);
    return draft ? { ...session, ...draft } : null;
  });
}

export async function readJobSession(url) {
  if (!url) return null;
  const key = jobKey(url);
  return (await chrome.storage.session.get(key))[key]?.session || null;
}

export async function readWindowSession(windowId) {
  const key = windowKey(windowId);
  const state = await chrome.storage.session.get([key, LEGACY_KEY]);
  const saved = state[key];
  if (saved?.jobUrl) return readJobSession(saved.jobUrl);
  if (saved?.session) return saved.session;
  return state[LEGACY_KEY] || null;
}

export async function writeSidebarSession(windowId, session) {
  const { jobSessionUrl } = session;
  const key = windowKey(windowId);
  return navigator.locks.request(SIDEBAR_LOCK, async () => {
    const recordKey = jobSessionUrl ? jobKey(jobSessionUrl) : key;
    const stored = (await chrome.storage.session.get(recordKey))[recordKey]?.session;
    const cachedResult = stored?.lastResult;
    // A composer or tab-change write queued during a Viewer save can contain an
    // older draft. Keep its new UI fields while carrying forward newer metadata.
    const draft = cachedResult && session.lastResult && compareDraftRevisions(cachedResult, session.lastResult) > 0
      ? updatedResumeDraft(session, {
        serverUrl: stored.resumeServerUrl, resumeId: cachedResult.resumeId, result: cachedResult,
      }, { refresh: true })
      : null;
    const next = draft ? { ...session, ...draft } : session;
    const entry = jobSessionUrl
      ? { [key]: { jobUrl: jobSessionUrl }, [recordKey]: { savedAt: Date.now(), session: next } }
      : { [key]: { session: next } };
    try {
      await chrome.storage.session.set(entry);
    } catch (error) {
      if (!/quota/i.test(error.message)) throw error;
      const stored = await chrome.storage.session.get(null);
      const active = new Set(Object.entries(stored)
        .filter(([name]) => name.startsWith(WINDOW_PREFIX) || name === LEGACY_KEY)
        .map(([, value]) => jobKey(value?.jobUrl)));
      const oldJobs = Object.entries(stored)
        .filter(([name]) => name.startsWith(JOB_PREFIX) && !active.has(name) && !(name in entry))
        .sort(([, a], [, b]) => a.savedAt - b.savedAt);
      for (const [oldKey] of oldJobs) {
        await chrome.storage.session.remove(oldKey);
        try {
          await chrome.storage.session.set(entry);
          return;
        } catch (nextError) {
          if (!/quota/i.test(nextError.message)) throw nextError;
        }
      }
      throw error;
    }
  });
}

export async function removeWindowSession(windowId) {
  await chrome.storage.session.remove([windowKey(windowId), pendingSelectionKey(windowId)]);
}

export async function clearDeletedResumeFromSessions(resumeId) {
  return updateStoredSessions((session) => {
    const deletedDraft = session.resumeId === resumeId || session.lastResult?.resumeId === resumeId;
    const deletedMessage = session.messages?.some((message) => message.result?.resumeId === resumeId);
    if (!deletedDraft && !deletedMessage) return null;
    return {
      ...session,
      ...(deletedDraft && { resumeId: '', resumeServerUrl: '', lastResult: null, viewingVersion: null, inlineResumeOpen: false }),
      messages: session.messages?.map((message) =>
        message.result?.resumeId === resumeId ? { ...message, result: null } : message),
    };
  });
}

const JOB_PREFIX = 'sidebarJobSession:';
const WINDOW_PREFIX = 'sidebarWindowSession:';
const LEGACY_KEY = 'activeSidebarSession';

const jobKey = (url) => JOB_PREFIX + url;
const windowKey = (id) => id === null ? LEGACY_KEY : WINDOW_PREFIX + id;
export const pendingSelectionKey = (id) => id == null ? 'pendingSelection' : 'pendingSelection:' + id;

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
  const entry = jobSessionUrl
    ? { [key]: { jobUrl: jobSessionUrl }, [jobKey(jobSessionUrl)]: { savedAt: Date.now(), session } }
    : { [key]: { session } };
  return navigator.locks.request('paint-it-black-sidebar-sessions', async () => {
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
  await navigator.locks.request('paint-it-black-sidebar-sessions', async () => {
    const stored = await chrome.storage.session.get(null);
    const updates = {};
    for (const [key, entry] of Object.entries(stored)) {
      if (!key.startsWith(JOB_PREFIX) && !key.startsWith(WINDOW_PREFIX) && key !== LEGACY_KEY) continue;
      const session = entry?.session || (key === LEGACY_KEY ? entry : null);
      if (!session) continue;
      const deletedDraft = session.resumeId === resumeId || session.lastResult?.resumeId === resumeId;
      const deletedMessage = session.messages?.some((message) => message.result?.resumeId === resumeId);
      if (!deletedDraft && !deletedMessage) continue;
      const next = {
        ...session,
        ...(deletedDraft && { resumeId: '', lastResult: null, viewingVersion: null, inlineResumeOpen: false }),
        messages: session.messages?.map((message) =>
          message.result?.resumeId === resumeId ? { ...message, result: null } : message),
      };
      updates[key] = entry.session ? { ...entry, session: next } : next;
    }
    if (Object.keys(updates).length) await chrome.storage.session.set(updates);
  });
}

import { normalizeServerUrl } from '../settings-store.js';
import { t } from '../shared/i18n.js';

export const REVIEW_ACTIVITY_KEY = 'resumeReviewActivity';
const PENDING = 'pendingResumeReviewActivity';
const LIMIT = 40;

export function reviewActivityText(action, { version, sourceVersion } = {}) {
  const suffix = Number.isSafeInteger(version) && version > 0 ? ` · v${version}` : '';
  switch (action) {
    case 'apply': return t('activity.apply') + suffix;
    case 'discard': return t('activity.discard');
    case 'saveAs': return t('activity.saveAs') + suffix;
    case 'savePdf': return t('activity.savePdf') + suffix;
    case 'saveTex': return t('activity.saveTex') + suffix;
    case 'restore': return Number.isSafeInteger(sourceVersion) && sourceVersion > 0
      ? t('activity.restoreFrom', { sourceVersion }) + suffix : t('activity.restore') + suffix;
    default: return '';
  }
}

export function reviewActivityForSession(event, state) {
  if (!event?.id || !event.resumeId || event.resumeId !== state.lastResult?.resumeId ||
      !event.ownerSessionKey || event.ownerSessionKey !== state.previewOwnerId ||
      event.ownerWindowId !== state.hostWindowId || !event.serverUrl || !state.resumeServerUrl ||
      normalizeServerUrl(event.serverUrl) !== normalizeServerUrl(state.resumeServerUrl)) return null;
  const text = reviewActivityText(event.action, event);
  return text ? { id: event.id, text, action: event.action, candidateId: event.candidateId } : null;
}

async function pending() {
  return (await chrome.storage.session.get(PENDING))[PENDING] || [];
}

// The viewer may outlive its panel. Buffer only action identifiers and revision
// numbers until the owner saves its chat, never filenames, PDF data or TeX.
export async function publishReviewActivity(session, action, { version, sourceVersion, candidateId } = {}) {
  if (!session?.result?.resumeId || !session.ownerSessionKey || !session.serverUrl ||
      !Number.isInteger(session.ownerWindowId) || !reviewActivityText(action)) return;
  const event = {
    id: crypto.randomUUID(), action,
    ownerWindowId: session.ownerWindowId, ownerSessionKey: session.ownerSessionKey,
    serverUrl: normalizeServerUrl(session.serverUrl), resumeId: session.result.resumeId,
  };
  if (Number.isSafeInteger(version)) event.version = version;
  if (Number.isSafeInteger(sourceVersion)) event.sourceVersion = sourceVersion;
  if (typeof candidateId === 'string') event.candidateId = candidateId;
  await navigator.locks.request(PENDING, async () => {
    const entries = [...await pending(), event].slice(-LIMIT);
    await chrome.storage.session.set({ [PENDING]: entries, [REVIEW_ACTIVITY_KEY]: event });
  });
}

export async function pendingReviewActivities(state) {
  return (await pending()).map((event) => reviewActivityForSession(event, state)).filter(Boolean);
}

export async function acknowledgeReviewActivity(activity) {
  await navigator.locks.request(PENDING, async () => {
    const entries = (await pending()).filter(({ id }) => id !== activity.id);
    await chrome.storage.session.set({ [PENDING]: entries });
  });
}

// Opening a file picker is not a successful export. Subscribe before reading
// the current state so a fast local download is observed exactly once.
export function onPdfSaved(downloadId, callback) {
  if (!Number.isInteger(downloadId)) return;
  let finished = false;
  function check(state) {
    if (finished || state === 'in_progress') return;
    finished = true;
    chrome.downloads.onChanged.removeListener(changed);
    if (state === 'complete') void callback();
  }
  function changed(change) {
    if (change.id === downloadId && change.state) check(change.state.current);
  }
  chrome.downloads.onChanged.addListener(changed);
  void chrome.downloads.search({ id: downloadId }).then(([item]) => check(item?.state), () => check(null));
}

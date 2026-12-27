import {
  clearSavedFolder,
  getSavedFolder,
  isFolderPickerSupported,
  pickOutputFolder,
  requestFolderPermission,
  writePdfToFolder,
} from './folder-store.js';
import { wireExperienceLibrary } from './experience-library.js';
import { jobGapConfirmation, wireJobGaps } from './job-gaps.js';
import { getCliEffortOptions, getCliModelHint, getSavedApiModel } from './model-options.js';
import { discoverLocalModels } from '../local-models.js';
import { createApiModelPicker } from '../model-picker.js';
import { testAgentConnection } from '../agent-connection.js';
import { companionFetch } from '../companion-client.js';
import { fetchPdf, savePdfAs } from '../pdf-files.js';
import { candidateAction, GAP_PREVIEW_KEY } from '../resume-candidates.js';
import {
  REVIEW_ACTIVITY_KEY, acknowledgeReviewActivity, onPdfSaved, pendingReviewActivities,
  reviewActivityForSession, reviewActivityText,
} from './review-activity.js';
import { MASTER_CHANGED_KEY, masterLabel, readMasterContext, showMasterChange } from '../shared/master-change.js';
import { draftPdfPath, draftRestorePath, resumeFilePath } from '../resume-artifacts.js';
import { wireResumeLibrary } from './resume-library.js';
import { displayUrlHost, safeHttpUrl } from './resume-positions.js';
import { describeBackendRoute, inferencePolicyFor, modelEndpointOrigin } from '../shared/backend-route.js';
import { resolveJobIdentity, sameJobPosting } from '../shared/job-identity.js';
import {
  CUSTOM_CAREERS_ORIGINS_KEY, allowCustomCareersSite, customCareersSite,
  customCareersSiteAllowed, jobBoardPattern, looksLikeJobUrl, removeCustomCareersSite, wireJobBoardPermission,
} from '../shared/job-permissions.js';
import {
  RESUME_REVISION_COMMITTED_KEY,
  activeDraftVersion,
  applyResumeRevisionCommitToSessions,
  clearDeletedResumeFromSessions,
  compareDraftRevisions,
  pendingSelectionKey,
  readJobSession,
  readWindowSession,
  updatedResumeDraft,
  writeSidebarSession,
} from './job-session-store.js';
import {
  API_PROVIDER_LABELS,
  DEFAULT_SETTINGS,
  getHostedApiSettings,
  getLocalApiSettings,
  normalizeServerUrl,
  saveSettings,
  settingsWithDefaults,
} from '../settings-store.js';
import { isCustomSystemPrompt } from '../shared/system-prompt.js';
import { applyI18n, getLanguage, isZh, normalizeLanguage, setLanguage, t, translateApiProviderLabel, translateEffortLabel } from '../shared/i18n.js';

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'trk',
  'trkid',
  'trkinfo',
  'refid',
  'trackingid',
  'ebp',
  'recommendedflavor',
  'misid',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'lipi',
]);

let jobGaps;
const state = {
  settings: { ...DEFAULT_SETTINGS },
  health: null,
  healthCheckId: 0,
  hostWindowId: null,
  sessionKey: crypto.randomUUID(),
  previewOwnerId: crypto.randomUUID(),
  sessionUrl: '',
  jobSessionUrl: '',
  sessionToken: 0,
  sourceUrl: '',
  pageTitle: '',
  companyManual: false,
  jobTitleManual: false,
  jobDescriptionManual: false,
  folder: null,
  folderSeq: 0,
  localModelRequest: null,
  localModelResult: null,
  activeAbortController: null,
  activeRun: null,
  mutatingCandidate: false,
  displayedGapPreview: null,
  browsingResumes: false,
  resumeId: '',
  resumeServerUrl: '',
  keptForMaster: '',
  masterPrompt: null,
  archiveTabUrl: '',
  lastResult: null,
  viewingVersion: null,
  messages: [], // { role: 'user'|'assistant', text, intent?, result?, missingKeywords?, impactGaps? }
  clearedChatUndo: null,
  savingExperiences: new Set(),
  navDebounceTimer: null,
  navRetryTimer: null,
  navCheckSeq: 0,
  capture: { status: 'checking', tabId: null },
  manualJobTabId: null,
  manualJobTabUrl: '',
  archiveTabId: null,
  capturedSourceKey: '',
  confirmedCaptureDigest: '',
  tabNavigationTimes: new Map(),
  gestureCaptureOrigins: new Map(),
  jobAccess: null,
  promptedJobTabs: new Map(),
  initializing: true,
  toastReturnFocusEl: null,
  toastTimer: null,
};

const els = {
  btnStatusDot: document.getElementById('btn-status-dot'),
  statusShort: document.getElementById('status-short'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  experiencesDialog: document.getElementById('experiences-dialog'),
  btnSaveExperience: document.getElementById('btn-save-experience'),
  alertStrip: document.getElementById('alert-strip'),
  alertStripText: document.getElementById('alert-strip-text'),
  btnRetryHealth: document.getElementById('btn-retry-health'),

  jobHeadline: document.getElementById('job-headline'),
  jobSubline: document.getElementById('job-subline'),
  jobCaptureSource: document.getElementById('job-capture-source'),
  jobCaptureHint: document.getElementById('job-capture-hint'),
  masterSource: document.getElementById('master-source'),
  masterLabel: document.getElementById('master-label'),
  btnSwitchMaster: document.getElementById('btn-switch-master'),
  btnPasteJob: document.getElementById('btn-paste-job'),
  btnAcceptJobCapture: document.getElementById('btn-accept-job-capture'),
  btnOpenJobUrl: document.getElementById('btn-open-job-url'),
  btnExtractTab: document.getElementById('btn-extract-tab'),
  jobAccessDialog: document.getElementById('job-access-dialog'),
  jobAccessHost: document.getElementById('job-access-host'),
  jobAccessStatus: document.getElementById('job-access-status'),
  btnAllowJobSite: document.getElementById('btn-allow-job-site'),
  btnLoadJobOnce: document.getElementById('btn-load-job-once'),
  btnPasteJobManually: document.getElementById('btn-paste-job-manually'),
  btnCloseJobAccess: document.getElementById('btn-close-job-access'),
  btnToggleJobEdit: document.getElementById('btn-toggle-job-edit'),
  jobEditor: document.getElementById('job-editor'),
  companyInput: document.getElementById('company-input'),
  jobTitleInput: document.getElementById('job-title-input'),
  jdTextarea: document.getElementById('jd-textarea'),

  btnGenerate: document.getElementById('btn-generate'),
  btnOpenPreview: document.getElementById('btn-open-preview'),
  btnSavePdf: document.getElementById('btn-save-pdf'),
  draftStrip: document.getElementById('draft-strip'),
  draftPageBadge: document.getElementById('draft-page-badge'),
  draftPageCount: document.getElementById('draft-page-count'),
  revisionBar: document.getElementById('revision-bar'),
  btnRestoreRevision: document.getElementById('btn-restore-revision'),
  runStrip: document.getElementById('run-strip'),
  runLabel: document.getElementById('run-label'),
  btnSwitchRun: document.getElementById('btn-switch-run'),
  btnStopRun: document.getElementById('btn-stop-run'),
  candidateStrip: document.getElementById('draft-candidate-strip'),
  candidateLabel: document.getElementById('draft-candidate-label'),
  btnPreviewCandidate: document.getElementById('btn-preview-candidate'),
  btnApplyCandidate: document.getElementById('btn-apply-candidate'),
  btnDiscardCandidate: document.getElementById('btn-discard-candidate'),

  clearChatHint: document.getElementById('clear-chat-hint'),
  chatMessages: document.getElementById('chat-messages'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  btnSend: document.getElementById('btn-send'),
  btnStop: document.getElementById('btn-stop'),
  btnModelInline: document.getElementById('btn-model-inline'),
  modelDestination: document.getElementById('model-destination'),
  modelName: document.getElementById('model-name'),
  btnClearChat: document.getElementById('btn-clear-chat'),

  editorJobStrip: document.getElementById('editor-job-strip'),
  editorChat: document.getElementById('editor-chat'),
  editorContextNote: document.getElementById('editor-context-note'),
  resumeActionDialog: document.getElementById('resume-action-dialog'),

  settingsDialog: document.getElementById('settings-dialog'),
  btnAdvancedSettings: document.getElementById('btn-advanced-settings'),
  agentSelect: document.getElementById('agent-select'),
  backendDisclosure: document.getElementById('backend-disclosure'),
  btnAtsPermission: document.getElementById('btn-ats-permission'),
  atsPermissionStatus: document.getElementById('ats-permission-status'),
  btnCustomSitePermission: document.getElementById('btn-custom-site-permission'),
  customSitePermissionStatus: document.getElementById('custom-site-permission-status'),
  cliModelField: document.getElementById('cli-model-field'),
  modelSelect: document.getElementById('model-select'),
  modelDiscoveryHint: document.getElementById('model-discovery-hint'),
  apiModelField: document.getElementById('api-model-field'),
  apiModelSelect: document.getElementById('api-model-select'),
  apiModelInput: document.getElementById('api-model-input'),
  apiModelHint: document.getElementById('api-model-hint'),
  localApiFields: document.getElementById('local-api-fields'),
  localOnlyInference: document.getElementById('local-only-inference'),
  localApiBaseUrl: document.getElementById('local-api-base-url'),
  localApiKey: document.getElementById('local-api-key'),
  btnRefreshLocalModels: document.getElementById('btn-refresh-local-models'),
  settingEffort: document.getElementById('setting-effort'),
  btnTestConnection: document.getElementById('btn-test-connection'),
  connectionTestStatus: document.getElementById('connection-test-status'),
  selectedFolderName: document.getElementById('selected-folder-name'),
  btnPickFolder: document.getElementById('btn-pick-folder'),
  btnClearFolder: document.getElementById('btn-clear-folder'),
  systemPromptStatus: document.getElementById('system-prompt-status'),
  btnEditSystemPrompt: document.getElementById('btn-edit-system-prompt'),
  btnToggleLanguage: document.getElementById('btn-toggle-language'),

  toast: document.getElementById('app-toast'),
  toastMessage: document.getElementById('toast-message'),
  toastDismiss: document.getElementById('toast-dismiss'),
  srAnnouncer: document.getElementById('sr-announcer'),
};

const apiModelPicker = createApiModelPicker({
  select: els.apiModelSelect,
  input: els.apiModelInput,
  manual: document.getElementById('api-model-manual'),
  back: document.getElementById('api-model-back'),
});

function isMacClient() {
  const plat = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /mac/i.test(plat);
}

function isTrackableWebUrl(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

function normalizeJobUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  if (!/^https?:\/\//i.test(input)) return input;
  try {
    const u = new URL(input);
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith('utm_')) {
        u.searchParams.delete(key);
      }
    }
    u.searchParams.sort();
    // Preserve SPA hash routes (#/... or #!/...), strip bare scroll anchors
    if (!u.hash.startsWith('#/') && !u.hash.startsWith('#!/')) {
      u.hash = '';
    }
    return u.toString();
  } catch {
    return input.split('#')[0];
  }
}

function updateJobDisplay() {
  const { status, source, hint } = state.capture;
  const parked = status === 'parked' || status === 'checking';
  const company = els.companyInput.value.trim();
  const title = els.jobTitleInput.value.trim();
  const jdLen = els.jdTextarea.value.trim().length;

  if (parked) {
    els.jobHeadline.textContent = status === 'checking' ? t('sp.checkingActiveTab') : t('sp.noJobLoaded');
  } else if (company && title) {
    els.jobHeadline.textContent = `${company} · ${title}`;
  } else if (title) {
    els.jobHeadline.textContent = title;
  } else if (company) {
    els.jobHeadline.textContent = company;
  } else if (jdLen > 0) {
    els.jobHeadline.textContent = t('sp.jobLoadedAutoDetect');
  } else {
    els.jobHeadline.textContent = status === 'manual' ? t('sp.pastedJob') : t('sp.jobDetails');
  }
  els.jobHeadline.title = els.jobHeadline.textContent;

  const edited = status === 'ready' && state.jobDescriptionManual && !state.capture.selected;
  const sourceText = parked ? '' :
    edited ? t('sp.editedDescription') : source || (status === 'archive' ? t('sp.captureSourceFromResumes') : t('sp.pastedDescription'));
  els.jobCaptureSource.textContent = sourceText;
  if (els.jobSubline) els.jobSubline.hidden = !sourceText;
  els.jobCaptureHint.textContent = hint || '';
  els.jobCaptureHint.hidden = !hint;
  els.btnPasteJob.hidden = !parked || Boolean(state.activeAbortController);
  els.btnToggleJobEdit.hidden = parked;
  els.btnAcceptJobCapture.hidden = status !== 'review';
  els.btnAcceptJobCapture.disabled = jdLen < 30;
  const sourceUrl = parked ? '' : safeHttpUrl(state.sourceUrl);
  els.btnOpenJobUrl.hidden = !sourceUrl;
  if (sourceUrl) {
    const host = displayUrlHost(sourceUrl);
    els.btnOpenJobUrl.title = host ? t('sp.openJobPostHost', { host }) : t('sp.openJobPost');
  } else {
    els.btnOpenJobUrl.title = t('sp.openJobPost');
  }
}

function setJobEditorOpen(open) {
  els.jobEditor.hidden = !open;
  els.btnToggleJobEdit.setAttribute('aria-expanded', String(open));
}

function setJobCapture(capture) {
  state.capture = capture;
  if (capture.status === 'review') setJobEditorOpen(true);
  else if (['checking', 'parked'].includes(capture.status)) setJobEditorOpen(false);
  updateJobDisplay();
  setBusy(Boolean(state.activeAbortController));
  if (['ready', 'manual', 'archive'].includes(capture.status)) {
    if (!state.initializing && !state.browsingResumes) void checkMasterSource();
  } else {
    state.masterPrompt?.abort();
    els.masterSource.hidden = true;
  }
}

function canGenerateForCapture() {
  return ['ready', 'manual'].includes(state.capture.status) && els.jdTextarea.value.trim().length >= 30;
}

function canChatForCapture() {
  return ['ready', 'manual', 'archive'].includes(state.capture.status);
}

function announceScreenReader(text) {
  if (typeof document.ariaNotify === 'function') {
    try {
      document.ariaNotify(text);
      return;
    } catch {
      // fallback
    }
  }
  els.srAnnouncer.textContent = '';
  requestAnimationFrame(() => {
    els.srAnnouncer.textContent = text;
  });
}

function showToast(message, variant = 'info', { autoHideMs = 5000 } = {}) {
  if (els.settingsDialog.open || els.resumeActionDialog.open) return;
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }

  state.toastReturnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  els.toast.dataset.variant = variant;
  els.toastMessage.textContent = message;

  try {
    if (typeof els.toast.showPopover === 'function') {
      els.toast.showPopover();
    } else {
      els.toast.classList.add(':popover-open');
    }
  } catch {
    els.toast.classList.add(':popover-open');
  }

  announceScreenReader(message);

  if (autoHideMs > 0) {
    const scheduleHide = () => {
      state.toastTimer = setTimeout(() => {
        if (els.toast.contains(document.activeElement)) {
          scheduleHide();
          return;
        }
        hideToast(false);
      }, autoHideMs);
    };
    scheduleHide();
  }
}

function hideToast(restoreFocus = false) {
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }
  try {
    if (typeof els.toast.hidePopover === 'function' && els.toast.matches(':popover-open')) {
      els.toast.hidePopover();
    }
  } catch {
    // ignore
  }
  els.toast.classList.remove(':popover-open');

  if (restoreFocus && state.toastReturnFocusEl && document.contains(state.toastReturnFocusEl)) {
    state.toastReturnFocusEl.focus();
  }
}

async function openOrFocusPreviewWindowDirect({ focus = true } = {}) {
  const previewUrl = chrome.runtime.getURL('preview/preview.html');

  try {
    const allWindows = await chrome.windows.getAll({ populate: true });
    for (const win of allWindows) {
      const matchTab = win.tabs?.find((t) => t.url && t.url.startsWith(previewUrl));
      if (matchTab && typeof win.id === 'number') {
        const updateOpts = {};
        if (win.state === 'minimized') updateOpts.state = 'normal';
        if (focus) {
          updateOpts.focused = true;
          updateOpts.drawAttention = true;
        }
        if (Object.keys(updateOpts).length > 0) {
          await chrome.windows.update(win.id, updateOpts);
        }
        if (typeof matchTab.id === 'number' && focus) {
          await chrome.tabs.update(matchTab.id, { active: true });
        }
        return { ok: true, windowId: win.id, reused: true };
      }
    }
  } catch (err) {
    console.warn('Could not scan existing windows:', err);
  }

  const availLeft = globalThis.screen?.availLeft ?? 0;
  const availTop = globalThis.screen?.availTop ?? 0;
  const availW = globalThis.screen?.availWidth || 1280;
  const availH = globalThis.screen?.availHeight || 860;
  const width = Math.max(520, Math.min(820, availW - 60));
  const height = Math.max(560, Math.min(920, availH - 80));

  let left;
  let top;
  try {
    const hostWin = await chrome.windows.getLastFocused();
    if (hostWin && typeof hostWin.left === 'number' && typeof hostWin.top === 'number') {
      const hostW = hostWin.width || availW;
      const desiredLeft = Math.round(hostWin.left + Math.max(20, (hostW - width - 420) / 2));
      const minLeft = availLeft + 16;
      const maxLeft = Math.max(minLeft, availLeft + availW - width - 16);
      left = Math.min(maxLeft, Math.max(minLeft, desiredLeft));
      top = Math.max(availTop + 20, Math.round(hostWin.top + 28));
    }
  } catch {
    // let Chrome decide
  }

  const createOpts = {
    url: previewUrl,
    type: 'popup',
    width,
    height,
    focused: Boolean(focus),
  };
  if (typeof left === 'number' && typeof top === 'number') {
    createOpts.left = left;
    createOpts.top = top;
  }

  try {
    const created = await chrome.windows.create(createOpts);
    return { ok: true, windowId: created?.id ?? null, reused: false };
  } catch {
    const created = await chrome.windows.create({
      url: previewUrl,
      type: 'popup',
      width,
      height,
      focused: Boolean(focus),
    });
    return { ok: true, windowId: created?.id ?? null, reused: false };
  }
}

async function persistActiveSession() {
  try {
    await writeSidebarSession(state.hostWindowId, {
      sessionKey: state.sessionKey,
      previewOwnerId: state.previewOwnerId,
      sessionUrl: state.sessionUrl,
      jobSessionUrl: state.jobSessionUrl,
      sourceUrl: state.sourceUrl,
      pageTitle: state.pageTitle,
      company: els.companyInput.value,
      jobTitle: els.jobTitleInput.value,
      jobDescription: els.jdTextarea.value,
      companyManual: state.companyManual,
      jobTitleManual: state.jobTitleManual,
      jobDescriptionManual: state.jobDescriptionManual,
      resumeId: state.resumeId,
      resumeServerUrl: state.resumeServerUrl,
      keptForMaster: state.keptForMaster,
      archiveTabUrl: state.archiveTabUrl,
      archiveTabId: state.archiveTabId,
      manualJobTabId: state.manualJobTabId,
      manualJobTabUrl: state.manualJobTabUrl,
      capturedSourceKey: state.capturedSourceKey,
      confirmedCaptureDigest: state.confirmedCaptureDigest,
      lastResult: state.lastResult,
      viewingVersion: state.viewingVersion,
      composerText: els.chatInput.value,
      messages: state.messages.slice(-40),
    });
    return true;
  } catch (error) {
    if (/quota/i.test(error.message)) {
      showToast(t('sp.storageFullToast'), 'error');
    }
    return false;
  }
}

function addCommand(text, id = crypto.randomUUID()) {
  if (!text || state.messages.some((message) => message.id === id)) return;
  state.messages.push({ role: 'user', intent: 'command', id, text });
}

async function receiveReviewActivity(activity) {
  if (!activity) return;
  if (activity.action === 'discard' && activity.candidateId && activity.candidateId === state.lastResult?.candidate?.id) {
    state.lastResult = { ...state.lastResult, candidate: null };
    renderActiveDraftStrip();
  }
  addCommand(activity.text, activity.id);
  renderChatThread();
  if (await persistActiveSession()) await acknowledgeReviewActivity(activity);
}

async function recoverReviewActivity() {
  const { sessionToken } = state;
  if (!state.lastResult?.resumeId) return;
  for (const activity of await pendingReviewActivities(state)) {
    if (sessionToken !== state.sessionToken) return;
    await receiveReviewActivity(activity);
  }
}

function resetSession() {
  const hadScopedResume = Boolean(state.resumeId);
  state.masterPrompt?.abort();
  state.keptForMaster = '';
  els.masterSource.hidden = true;
  state.sessionToken += 1;
  state.sessionKey = crypto.randomUUID();
  state.previewOwnerId = crypto.randomUUID();

  if (state.activeAbortController) {
    state.activeAbortController.abort();
    state.activeAbortController = null;
    setBusy(false);
  }

  state.sessionUrl = '';
  state.jobSessionUrl = '';
  state.sourceUrl = '';
  state.pageTitle = '';
  state.companyManual = false;
  state.jobTitleManual = false;
  state.jobDescriptionManual = false;
  state.resumeId = '';
  state.resumeServerUrl = '';
  state.archiveTabUrl = '';
  state.archiveTabId = null;
  state.manualJobTabId = null;
  state.manualJobTabUrl = '';
  state.capturedSourceKey = '';
  state.confirmedCaptureDigest = '';
  state.lastResult = null;
  state.viewingVersion = null;
  state.messages = [];
  state.clearedChatUndo = null;

  els.companyInput.value = '';
  els.jobTitleInput.value = '';
  els.jdTextarea.value = '';
  els.chatInput.value = '';
  els.jobEditor.hidden = true;
  els.btnToggleJobEdit.setAttribute('aria-expanded', 'false');

  updateJobDisplay();
  renderActiveDraftStrip();
  renderRunStrip();
  renderChatThread();
  if (hadScopedResume && state.health && !state.health.masters?.length) applyHealthResponse(state.health);
}

async function publishPreviewSession({
  result = state.lastResult,
  viewingVersion = state.viewingVersion,
  status = 'ready',
  progress = 100,
  statusMessage = '',
  bumpNonce = false,
  openWindow = false,
  focusWindow = false,
  sameWindowOnly = false,
} = {}) {
  const { previewOwnerId, sessionToken, hostWindowId } = state;
  const serverUrl = currentResumeServerUrl();
  const published = await navigator.locks.request('paint-it-black-preview-session', async () => {
    const existing = (await chrome.storage.session.get('previewSession')).previewSession || {};
    if (state.sessionToken !== sessionToken ||
        (sameWindowOnly && existing.ownerWindowId != null && existing.ownerWindowId !== hostWindowId)) return false;
    const sameDraft = existing.ownerWindowId === hostWindowId &&
      existing.ownerSessionKey === previewOwnerId && existing.serverUrl === serverUrl &&
      sameDraftIdentity(existing.result, result);
    if (sameDraft && compareDraftRevisions(result, existing.result) < 0) return false;
    const nextSession = {
      serverUrl,
      ownerWindowId: hostWindowId,
      ownerSessionKey: previewOwnerId,
      result,
      viewingVersion: viewingVersion || result?.activeVersion || 1,
      status,
      progress,
      statusMessage,
      revisionNonce: bumpNonce ? Date.now() : existing.revisionNonce || Date.now(),
      ...(sameDraft && existing.lastCommitNonce && { lastCommitNonce: existing.lastCommitNonce }),
    };
    await chrome.storage.session.set({ previewSession: nextSession });
    if (result) await chrome.storage.local.set({ lastPreviewSession: nextSession });
    else await chrome.storage.local.remove('lastPreviewSession');
    return true;
  });

  if (published && openWindow && state.sessionToken === sessionToken) {
    return openOrFocusPreviewWindowDirect({ focus: focusWindow });
  }
  return { ok: true };
}

function currentResumeServerUrl() {
  return state.resumeServerUrl || normalizeServerUrl(state.settings.serverUrl);
}

function sameDraftIdentity(left, right) {
  if (!left || !right) return false;
  if (left.resumeId || right.resumeId) return Boolean(left.resumeId && left.resumeId === right.resumeId);
  return Boolean(left.folderSlug && left.folderSlug === right.folderSlug);
}

function getCurrentPreviewUrl(result, version = null) {
  const { pdf } = draftViewAssets(result, version);
  return pdf ? `${currentResumeServerUrl()}${pdf}` : '';
}

function applyDraftRevision(update, options) {
  const draft = updatedResumeDraft(state, update, options);
  if (!draft) return false;
  Object.assign(state, draft);
  renderActiveDraftStrip();
  return true;
}

async function readResumeDraft(serverUrl, resumeId, signal) {
  const response = await companionFetch(serverUrl, `/api/resumes/${encodeURIComponent(resumeId)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', cache: 'no-store', signal,
  });
  if (!response.ok) return null;
  const data = await response.json();
  return data.kind === 'draft' && data.resumeId === resumeId && data.draft?.resumeId === resumeId ? data.draft : null;
}

async function refreshActiveResume() {
  const { sessionToken } = state;
  const resumeId = state.lastResult?.resumeId;
  if (!resumeId || state.resumeId !== resumeId || state.activeAbortController) return;
  const serverUrl = currentResumeServerUrl();
  try {
    const saved = await chrome.storage.session.get(RESUME_REVISION_COMMITTED_KEY);
    if (state.sessionToken !== sessionToken || state.resumeId !== resumeId || state.activeAbortController) return;
    const committed = saved[RESUME_REVISION_COMMITTED_KEY];
    if (committed && applyDraftRevision(committed)) void applyResumeRevisionCommitToSessions(committed).catch(() => {});
    const { lastResult } = state;
    const result = await readResumeDraft(serverUrl, resumeId, AbortSignal.timeout(5000));
    if (!result || state.sessionToken !== sessionToken ||
        state.lastResult !== lastResult || state.activeAbortController) return;
    if (applyDraftRevision({ serverUrl, resumeId, result }, { refresh: true })) await persistActiveSession();
  } catch {
    // Keep the cached draft available while the companion cannot be reached.
  }
}

// Reopening a job and older Companions' review errors have no candidate ID.
// Never guess between archives or follow a URL that now advertises another job.
async function findReviewDraft(serverUrl, posting, masterId, signal) {
  if (!posting.sourceUrl || !posting.companyName || !posting.jobTitle) return null;
  const response = await companionFetch(serverUrl, '/api/resumes', { signal });
  if (!response.ok) return null;
  const { items } = await response.json();
  const master = items.find((item) => item.kind === 'master' && item.active);
  if (!master || (masterId && masterId !== master.id)) return null;
  const matches = items.filter((item) => item.kind === 'draft' && item.canLoad &&
    (item.masterId ? item.masterId === master.id : item.workspaceLabel === master.workspaceLabel) &&
    item.sourceUrl === posting.sourceUrl && sameJobPosting(posting, item));
  if (matches.length !== 1) return null;
  const draft = await readResumeDraft(serverUrl, matches[0].id, signal);
  return draft?.masterUsed === master.filename && draft.sourceUrl === posting.sourceUrl && sameJobPosting(posting, draft)
    ? draft : null;
}

async function restoreCandidate(serverUrl, { reference, signal, isCurrent } = {}) {
  const { sessionToken, lastResult, resumeId, sourceUrl, capture } = state;
  if (reference && (!reference.id || !reference.resumeId)) return false;
  const posting = { sourceUrl, companyName: els.companyInput.value.trim(), jobTitle: els.jobTitleInput.value.trim() };
  const target = reference?.resumeId || lastResult?.resumeId;
  if (lastResult && lastResult.resumeId !== target) return false;
  const timeout = AbortSignal.timeout(5000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const draft = target ? await readResumeDraft(serverUrl, target, requestSignal)
    : await findReviewDraft(serverUrl, posting, resumeId, requestSignal);
  const candidate = draft?.candidate;
  if (!candidate?.id || draft.readOnly || candidate.resumeId !== draft.resumeId ||
      (reference && candidate.id !== reference.id) || (lastResult && compareDraftRevisions(draft, lastResult) < 0)) return false;
  if (state.sessionToken !== sessionToken || state.lastResult !== lastResult || state.resumeId !== resumeId ||
      currentResumeServerUrl() !== serverUrl || signal?.aborted || (isCurrent && !isCurrent())) return false;
  if (!lastResult && sourceUrl && draft.sourceUrl !== sourceUrl) return false;
  if (!target && (state.capture !== capture || state.sourceUrl !== sourceUrl ||
      els.companyInput.value.trim() !== posting.companyName || els.jobTitleInput.value.trim() !== posting.jobTitle ||
      (isCurrent && state.jobDescriptionManual))) return false;

  // This is still the saved revision, with an unsaved preview. Keep the job
  // and chat intact and skip the normal first-generation PDF export.
  state.lastResult = draft;
  state.resumeId = draft.resumeId;
  state.resumeServerUrl = serverUrl;
  state.viewingVersion = activeDraftVersion(draft);
  renderActiveDraftStrip();
  if (!state.messages.length) renderChatThread();
  await persistActiveSession();
  if (state.sessionToken === sessionToken && state.lastResult === draft) {
    await publishPreviewSession({ sameWindowOnly: Boolean(isCurrent) });
  }
  return true;
}

function draftViewAssets(result, version) {
  if (!result) return {};
  const activeVersion = activeDraftVersion(result);
  const selected = version || activeVersion;
  const revision = Array.isArray(result.revisions) && result.revisions.find((entry) => entry.version === selected);
  const active = selected === activeVersion;
  let { hasPdf, hasTex, pdfUrl, texUrl } = revision || {};
  if (active) {
    hasPdf = result.activeHasPdf ?? hasPdf ?? result.hasPdf;
    hasTex = result.activeHasTex ?? hasTex ?? result.hasTex;
    pdfUrl = pdfUrl || result.activePdfUrl;
    texUrl = texUrl || result.activeTexUrl;
  }
  if (selected === result.retrievedVersion) {
    ({ hasPdf, hasTex, downloadUrl: pdfUrl, texUrl } = result);
  }
  return {
    pdf: hasPdf === false ? '' : pdfUrl || draftPdfPath(result, selected),
    tex: hasTex === false ? '' : texUrl || (hasTex && result.resumeId ? resumeFilePath(result.resumeId, 'tex', active ? null : selected) : ''),
  };
}

async function openLibraryPreview({ serverUrl, result, viewingVersion } = {}) {
  if (!chrome.runtime?.id) {
    throw new Error(t('sp.extensionReloaded'));
  }
  const normalizedUrl = normalizeServerUrl(serverUrl || state.settings.serverUrl);
  const nextSession = {
    serverUrl: normalizedUrl,
    ownerWindowId: state.hostWindowId,
    ownerSessionKey: crypto.randomUUID(),
    result,
    viewingVersion: viewingVersion || activeDraftVersion(result),
    status: 'ready',
    progress: 100,
    statusMessage: '',
    revisionNonce: Date.now(),
  };
  await navigator.locks.request('paint-it-black-preview-session', async () => {
    await chrome.storage.session.set({ previewSession: nextSession });
    if (result) await chrome.storage.local.set({ lastPreviewSession: nextSession });
  });
  const res = await openOrFocusPreviewWindowDirect({ focus: true });
  if (!res?.ok) {
    throw new Error(res?.error || t('sp.couldNotOpenPreview'));
  }
  return res;
}

function getActiveAgentDisplayName() {
  const id = state.settings.agentId || 'antigravity';
  if (id === 'claude') return 'Claude Code';
  if (id === 'codex') return 'Codex';
  if (id === 'api') {
    const p = state.settings.apiProvider || 'openai';
    if (p === 'openrouter') return 'OpenRouter';
    if (p === 'local') return 'Local API';
    if (p === 'anthropic') return 'Anthropic API';
    if (p === 'gemini') return 'Gemini API';
    return 'OpenAI API';
  }
  return 'Antigravity';
}

function getEffectiveModel() {
  return state.settings.agentId === 'api' ? getSavedApiModel(state.settings) : state.settings.model || '';
}

const EFFORT_LABELS = {
  low: 'Low (fastest)',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
};

function updateComposerExperienceAction() {
  els.btnSaveExperience.hidden = !els.chatInput.value.trim();
}

function renderComposerPills() {
  const effectiveModel = getEffectiveModel();
  const activeAgent = state.health?.agents?.find((a) => a.id === state.settings.agentId);
  const activeModels = (state.settings.agentId === 'api'
    ? activeAgent?.providers?.[state.settings.apiProvider]?.models
    : activeAgent?.models) || [];
  const matchedModel = activeModels.find((m) => m.id === effectiveModel);
  let modelLabel =
    effectiveModel === 'cli-default'
      ? t('sp.cliDefault')
      : matchedModel?.label || effectiveModel ||
        (state.settings.agentId === 'antigravity' ? t('sp.autoFast') :
          state.settings.agentId === 'api' ? t('modelPicker.providerDefault') : t('sp.cliDefault'));
  if (state.settings.agentId === 'antigravity' && state.settings.effort && effectiveModel !== 'cli-default') {
    const supportsEffort = !matchedModel || !Array.isArray(matchedModel.efforts) || matchedModel.efforts.length > 0;
    if (supportsEffort) {
      modelLabel = `${modelLabel} (${state.settings.effort})`;
    }
  }
  const route = describeBackendRoute({
    ...state.settings,
    apiBaseUrl: state.settings.apiBaseUrl || activeAgent?.providers?.[state.settings.apiProvider]?.configuredEndpointOrigin,
    onDeviceVerified: state.health?.inferenceRouting?.onDeviceVerified === true,
  });
  els.modelDestination.textContent = route.label;
  els.modelName.textContent = modelLabel;
  els.btnModelInline.title = t('sp.modelPillTitle', { route: route.label, model: modelLabel, detail: route.detail });
  els.btnModelInline.setAttribute('aria-label', t('sp.modelPillAria', { route: route.label, model: modelLabel }));
  els.btnClearChat.hidden = state.messages.length === 0;
  updateComposerExperienceAction();
}

function renderSystemPromptStatus() {
  if (!els.systemPromptStatus) return;
  els.systemPromptStatus.textContent = isCustomSystemPrompt(state.settings.systemPrompt)
    ? t('sp.systemPromptCustomized')
    : t('sp.systemPromptDefault');
}

function renderFolderState() {
  renderSystemPromptStatus();
  if (!isFolderPickerSupported()) {
    els.selectedFolderName.textContent = t('sp.saveAsDialog');
    els.btnPickFolder.disabled = true;
    els.btnClearFolder.hidden = true;
  } else if (!state.folder) {
    els.selectedFolderName.textContent = t('sp.saveAsDialog');
    els.btnPickFolder.textContent = t('common.choose');
    els.btnClearFolder.hidden = true;
  } else {
    const suffix = state.folder.permission === 'granted' ? t('sp.folderReady') : t('sp.folderReconfirm');
    els.selectedFolderName.textContent = `${state.folder.name}${suffix}`;
    els.btnPickFolder.textContent = t('common.change');
    els.btnClearFolder.hidden = false;
  }
  renderComposerPills();
}

function syncLanguageButtons() {
  const zh = isZh();
  if (!els.btnToggleLanguage) return;
  const label = zh ? t('sp.switchLangTitleZh') : t('sp.switchLangTitleEn');
  els.btnToggleLanguage.setAttribute('aria-pressed', String(zh));
  els.btnToggleLanguage.title = label;
  els.btnToggleLanguage.setAttribute('aria-label', label);
}

function applySidepanelLanguageUI() {
  applyI18n();
  syncLanguageButtons();
  updateJobDisplay();
  renderActiveDraftStrip();
  renderChatThread();
  renderFolderState();
  renderRunStrip();
  if (state.health) {
    applyHealthResponse(state.health);
  } else if (els.btnStatusDot?.dataset?.state === 'offline') {
    applyHealthResponse(null);
  } else if (els.btnStatusDot?.dataset?.state === 'checking') {
    setConnectionStatus('checking', t('common.checking'));
  }
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(['settings', 'cachedHealthAgents']);
  state.settings = settingsWithDefaults(stored.settings);
  setLanguage(state.settings.language, { silent: true });
  applyI18n();
  syncLanguageButtons();
  if (!state.health && Array.isArray(stored.cachedHealthAgents) && stored.cachedHealthAgents.length > 0) {
    state.health = { agents: stored.cachedHealthAgents };
    renderAgentsAndModels(stored.cachedHealthAgents);
  }
  renderComposerPills();
}

function setConnectionStatus(connState, shortLabel, alertText = '') {
  els.btnStatusDot.dataset.state = connState;
  els.statusShort.textContent = shortLabel;
  if (connState === 'offline' || connState === 'auth-needed') {
    els.btnStatusDot.title = t('sp.clickToReconnect');
    els.btnStatusDot.setAttribute('aria-label', t('sp.statusClickReconnectAria', { label: shortLabel }));
  } else if (connState === 'ready') {
    els.btnStatusDot.title = t('sp.connectedClickRefresh');
    els.btnStatusDot.setAttribute('aria-label', t('sp.connectedClickRefreshAria'));
  } else {
    els.btnStatusDot.title = shortLabel;
    els.btnStatusDot.setAttribute('aria-label', shortLabel);
  }
  if (alertText) {
    els.alertStrip.hidden = false;
    els.alertStripText.textContent = alertText;
  } else {
    els.alertStrip.hidden = true;
    els.alertStripText.textContent = '';
  }
}

function updateEffortOptionsForSelection(preferredEffort = els.settingEffort.value || state.settings.effort || 'low') {
  const agentId = els.agentSelect.value || 'antigravity';
  const modelId = els.modelSelect.value || '';
  const agents = state.health?.agents || [];
  const selectedAgent = agents.find((a) => a.id === agentId);

  els.settingEffort.replaceChildren();
  els.settingEffort.disabled = false;

  if (agentId === 'codex' || agentId === 'claude') {
    const choices = getCliEffortOptions(selectedAgent, modelId, preferredEffort);
    for (const choice of choices.options) {
      const opt = document.createElement('option');
      opt.value = choice.value;
      opt.textContent = choice.label;
      els.settingEffort.append(opt);
    }
    els.settingEffort.value = choices.value;
    els.settingEffort.disabled = choices.disabled;
    return;
  }

  if (agentId === 'antigravity' && modelId !== 'cli-default') {
    const modelMeta =
      modelId === ''
        ? selectedAgent?.models?.find((m) => m.id === 'gemini-3.8-flash') ||
          selectedAgent?.models?.find((m) => Array.isArray(m.efforts) && m.efforts.length > 0)
        : selectedAgent?.models?.find((m) => m.id === modelId);

    const efforts = Array.isArray(modelMeta?.efforts) ? modelMeta.efforts : ['low', 'medium', 'high', 'xhigh'];

    if (efforts.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = t('effort.fixedForModel');
      els.settingEffort.append(opt);
      els.settingEffort.value = '';
      els.settingEffort.disabled = true;
      return;
    }

    for (const tier of efforts) {
      const opt = document.createElement('option');
      opt.value = tier;
      const tierLabel = translateEffortLabel(tier);
      opt.textContent =
        efforts.length === 1 ? t('effort.onlyTier', { label: tierLabel }) : tierLabel;
      els.settingEffort.append(opt);
    }

    if (preferredEffort && efforts.includes(preferredEffort)) {
      els.settingEffort.value = preferredEffort;
    } else {
      els.settingEffort.value = efforts[0];
    }
    return;
  }

  for (const [val, label] of [
    ['low', translateEffortLabel('low')],
    ['medium', translateEffortLabel('medium')],
    ['high', translateEffortLabel('high')],
    ['xhigh', translateEffortLabel('xhigh')],
    ['', t('effort.autoDefault')],
  ]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    els.settingEffort.append(opt);
  }
  els.settingEffort.value = [...els.settingEffort.options].some((o) => o.value === preferredEffort)
    ? preferredEffort
    : 'low';
}

function isApiSelection(backend) {
  return backend === 'api' || backend === 'local';
}

function selectedBackend(settings) {
  return settings.agentId === 'api' && settings.apiProvider === 'local' ? 'local' : settings.agentId;
}

function localConnectionDraft() {
  return {
    apiProvider: 'local',
    inferencePolicy: els.localOnlyInference.checked ? 'local-only' : '',
    apiBaseUrl: els.localApiBaseUrl.value.trim().replace(/\/+$/, ''),
    apiKey: els.localApiKey.value.trim(),
  };
}

function validateLocalApiUrl() {
  const field = els.localApiBaseUrl;
  const value = field.value.trim();
  field.setCustomValidity('');
  if (value) {
    let url;
    try { url = new URL(value); } catch { /* Report the same inline error for invalid URLs. */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) ||
        url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
      field.setCustomValidity(t('sp.localUrlInvalid'));
    }
  }
  return field.reportValidity();
}

function renderApiModelOptions(apiAgent) {
  const local = els.agentSelect.value === 'local';
  const provider = local ? 'local' : getHostedApiSettings(state.settings).apiProvider;
  const providerMeta = apiAgent?.providers?.[provider];
  const providerLabel = translateApiProviderLabel(provider, API_PROVIDER_LABELS[provider] || provider);
  const models = local ? state.localModelResult?.models || [] : providerMeta?.models || [];
  const defaultLabel = local
    ? (models.length === 1 ? t('sp.autoOnlyAvailableModel') : t('sp.selectModel'))
    : t('modelPicker.providerDefault');
  apiModelPicker.setModels(models, defaultLabel);
  els.btnRefreshLocalModels.disabled = Boolean(state.localModelRequest);
  if (!local) {
    els.apiModelHint.textContent = t('sp.apiModelHintHosted', { provider: providerLabel });
  } else if (state.localModelRequest) {
    els.apiModelHint.textContent = t('sp.apiModelHintLoading');
  } else if (state.localModelResult?.error) {
    els.apiModelHint.textContent = t('sp.apiModelHintError', { error: state.localModelResult.error });
  } else if (models.length === 1) {
    els.apiModelHint.textContent = t('sp.apiModelHintOne');
  } else if (models.length > 0) {
    els.apiModelHint.textContent = t('sp.apiModelHintMany', { count: models.length });
  } else if (state.localModelResult) {
    els.apiModelHint.textContent = t('sp.apiModelHintEmpty');
  } else {
    els.apiModelHint.textContent = t('sp.apiModelHintDefault');
  }
}

function hasChangedApiModelSource(before, after) {
  return before.apiProvider !== after.apiProvider || before.apiBaseUrl !== after.apiBaseUrl;
}

function cancelLocalModelRefresh() {
  state.localModelRequest?.abort();
  state.localModelRequest = null;
  state.localModelResult = null;
}

async function refreshLocalModels() {
  cancelLocalModelRefresh();
  if (!els.settingsDialog.open || els.agentSelect.value !== 'local' || !validateLocalApiUrl()) return;
  const request = new AbortController();
  state.localModelRequest = request;
  const { apiBaseUrl, apiKey } = localConnectionDraft();
  const { serverUrl } = state.settings;
  const render = () => renderApiModelOptions(state.health?.agents?.find((agent) => agent.id === 'api'));
  render();
  try {
    const models = await discoverLocalModels({
      serverUrl, baseUrl: apiBaseUrl, apiKey,
      inferencePolicy: localConnectionDraft().inferencePolicy,
      signal: request.signal,
    });
    if (state.localModelRequest === request) state.localModelResult = { models };
  } catch (error) {
    if (state.localModelRequest === request) state.localModelResult = { error: error.message };
  } finally {
    if (state.localModelRequest === request) {
      state.localModelRequest = null;
      render();
    }
  }
}

function renderModelOptionsForAgent(agentId, preferredModel = '', preferredEffort = state.settings.effort) {
  const agents = state.health?.agents || [];
  const isApi = isApiSelection(agentId);
  const local = agentId === 'local';
  const selectedAgent = agents.find((a) => a.id === (isApi ? 'api' : agentId));
  els.localApiFields.hidden = !local;
  els.localApiBaseUrl.disabled = !local;
  els.localApiKey.disabled = !local;
  els.cliModelField.hidden = isApi;
  els.apiModelField.hidden = !isApi;
  if (isApi) {
    renderApiModelOptions(selectedAgent);
    updateEffortOptionsForSelection(preferredEffort);
    return;
  }

  els.modelDiscoveryHint.hidden = agentId !== 'codex' && agentId !== 'claude';
  els.modelDiscoveryHint.textContent = els.modelDiscoveryHint.hidden ? '' : getCliModelHint(selectedAgent);

  els.modelSelect.replaceChildren();

  let normalizedModel = preferredModel;
  let normalizedEffort = preferredEffort;

  if (agentId === 'antigravity') {
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = t('sp.autoFastGemini');
    els.modelSelect.append(defaultOpt);

    const cliDefaultOpt = document.createElement('option');
    cliDefaultOpt.value = 'cli-default';
    cliDefaultOpt.textContent = t('sp.antigravityCliDefault');
    els.modelSelect.append(cliDefaultOpt);

    for (const model of selectedAgent?.models || []) {
      const opt = document.createElement('option');
      opt.value = model.id;
      opt.textContent = model.label;
      els.modelSelect.append(opt);
    }

    // Seamlessly migrate legacy effort-suffixed model IDs (e.g. gemini-4-hydrogen-high -> gemini-4-hydrogen + high)
    if (normalizedModel && ![...els.modelSelect.options].some((o) => o.value === normalizedModel)) {
      const m = String(normalizedModel).match(/^(.+)-(low|medium|high|xhigh)$/i);
      if (m && [...els.modelSelect.options].some((o) => o.value === m[1])) {
        normalizedModel = m[1];
        if (!normalizedEffort) normalizedEffort = m[2].toLowerCase();
      }
    }
  } else {
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = t('sp.cliDefault');
    els.modelSelect.append(defOpt);

    for (const model of selectedAgent?.models || []) {
      const opt = document.createElement('option');
      opt.value = model.id;
      opt.textContent = model.label;
      els.modelSelect.append(opt);
    }
  }

  if (normalizedModel && [...els.modelSelect.options].some((o) => o.value === normalizedModel)) {
    els.modelSelect.value = normalizedModel;
  } else {
    els.modelSelect.value = '';
  }
  updateEffortOptionsForSelection(normalizedEffort);
}

function renderAgentsAndModels(agents = []) {
  const preserveUiSelection = els.settingsDialog.open;
  const activeAgentVal = preserveUiSelection ? els.agentSelect.value : selectedBackend(state.settings);
  const activeModelVal = preserveUiSelection ? els.modelSelect.value : state.settings.model;
  const activeEffortVal = preserveUiSelection ? els.settingEffort.value : state.settings.effort;

  els.agentSelect.replaceChildren();
  for (const agent of agents) {
    if (agent.id === 'api') {
      els.agentSelect.append(new Option(t('sp.agentDirectApi'), 'api'), new Option(t('sp.agentLocalUrl'), 'local'));
      continue;
    }
    const opt = document.createElement('option');
    opt.value = agent.id;
    const tag = agent.installed === false ? t('sp.notInstalledTag') : '';
    opt.textContent = `${agent.label}${tag}`;
    els.agentSelect.append(opt);
  }
  if ([...els.agentSelect.options].some((option) => option.value === activeAgentVal)) {
    els.agentSelect.value = activeAgentVal;
  }
  renderModelOptionsForAgent(els.agentSelect.value || 'antigravity', activeModelVal, activeEffortVal);
  renderBackendDisclosure();
}

function renderBackendDisclosure() {
  const choice = els.agentSelect.value;
  const api = choice === 'local' ? localConnectionDraft() : getHostedApiSettings(state.settings);
  const configuredOrigin = state.health?.agents?.find((agent) => agent.id === 'api')
    ?.providers?.[api.apiProvider]?.configuredEndpointOrigin;
  const route = describeBackendRoute({
    agentId: isApiSelection(choice) ? 'api' : choice,
    ...api,
    apiBaseUrl: api.apiBaseUrl || configuredOrigin,
    onDeviceVerified: choice === 'local' &&
      api.apiBaseUrl === getLocalApiSettings(state.settings).apiBaseUrl &&
      state.health?.inferenceRouting?.onDeviceVerified === true,
  });
  const credentialHint = isApiSelection(choice) && configuredOrigin && !api.apiBaseUrl && api.apiKey
    ? (choice === 'local' ? t('sp.backendCredentialLocal') : t('sp.backendCredentialAdvanced'))
    : '';
  els.backendDisclosure.textContent = `${route.detail}${credentialHint}${t('sp.backendDisclosureSuffix')}`;
}

function applyHealthResponse(health) {
  if (!health) {
    state.health = null;
    const envName = isMacClient() ? 'macOS Terminal' : 'WSL';
    setConnectionStatus(
      'offline',
      t('common.offline'),
      t('sp.companionOfflineAlert', { env: envName }),
    );
    return false;
  }

  state.health = health;
  if (Array.isArray(health.agents) && health.agents.length > 0) {
    renderAgentsAndModels(health.agents);
    const agyAgent = health.agents.find((a) => a.id === 'antigravity');
    if (agyAgent?.models?.length > 0) {
      chrome.storage.local.set({ cachedHealthAgents: health.agents }).catch(() => {});
    }
  }
  renderComposerPills();

  const activeAgent = health.agents?.find((a) => a.id === state.settings.agentId) || health.agents?.[0];
  if (!state.resumeId && (health.resumeConfigured === false || health.masters?.length === 0)) {
    setConnectionStatus('auth-needed', t('sp.chooseResumeShort'), t('sp.chooseResumeAlert'));
    return false;
  }
  const shellHint = isMacClient() || health.platform === 'darwin' ? 'Terminal' : 'WSL';
  const apiProvider = state.settings.apiProvider || 'openai';
  const apiProviderMeta = activeAgent?.providers?.[apiProvider];
  const apiHasLocalEndpoint =
    apiProvider === 'local' ||
    /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|host\.docker\.internal|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^/]+\.local)(:\d+)?(\/|$)/i.test(
      state.settings.apiBaseUrl || '',
    );
  const apiReady =
    activeAgent?.id === 'api' &&
    (Boolean(state.settings.apiKey?.trim()) ||
      Boolean(activeAgent?.envKeys?.[apiProvider]) ||
      apiHasLocalEndpoint);

  if (!health.latex?.installed) {
    const installHint =
      isMacClient() || health.platform === 'darwin'
        ? t('sp.noTexMac')
        : t('sp.noTexWsl');
    setConnectionStatus('offline', t('sp.noTexShort'), installHint);
    return false;
  }
  if (activeAgent?.id === 'api') {
    if (inferencePolicyFor(state.settings) && !health.inferenceRouting?.onDeviceVerified) {
      setConnectionStatus('offline', t('sp.localCheckNeeded'), t('sp.localCheckAlert'));
      return false;
    }
    if (apiReady) {
      setConnectionStatus('ready', t('common.ready'));
      return true;
    }
    const providerName = apiProviderMeta?.label || apiProvider.toUpperCase();
    const envVar = apiProviderMeta?.envVar || `${apiProvider.toUpperCase()}_API_KEY`;
    setConnectionStatus(
      'auth-needed',
      t('sp.apiKeyShort'),
      t('sp.apiKeyAlert', { provider: providerName, envVar }),
    );
    return false;
  }
  if (!activeAgent?.installed) {
    setConnectionStatus(
      'offline',
      t('sp.noCliShort', { id: activeAgent?.id || 'CLI' }),
      activeAgent?.message || t('sp.noCliAlert', { label: activeAgent?.label || 'AI CLI', shell: shellHint }),
    );
    return false;
  }
  if (!activeAgent?.authenticated) {
    const loginCmd =
      activeAgent.id === 'claude' ? 'claude login' : activeAgent.id === 'codex' ? 'codex login' : 'agy';
    setConnectionStatus(
      'auth-needed',
      t('sp.signInShort'),
      t('sp.signInAlert', { cmd: loginCmd, shell: shellHint }),
    );
    return false;
  }
  setConnectionStatus('ready', t('common.ready'));
  return true;
}

async function checkServerHealth({ allowAutoWake = true, forceRefresh = false } = {}) {
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  const checkId = ++state.healthCheckId;
  setConnectionStatus('checking', t('common.checking'));

  const fetchHealth = async () => {
    const query = new URLSearchParams();
    if (forceRefresh) query.set('refresh', '1');
    if (inferencePolicyFor(state.settings)) query.set('inferencePolicy', 'local-only');
    const res = await companionFetch(baseUrl, `/api/health${query.size ? `?${query}` : ''}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  let health = null;
  try {
    health = await fetchHealth();
  } catch {
    if (checkId === state.healthCheckId && allowAutoWake && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) {
      setConnectionStatus('checking', t('sp.waking'));
      try {
        const wakeRes = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' });
        if (wakeRes?.ok) {
          health = await fetchHealth();
        }
      } catch {
        // fall through
      }
    }
  }

  return checkId === state.healthCheckId && applyHealthResponse(health);
}

async function reconnectLocalClients({ silent = false } = {}) {
  if (inferencePolicyFor(state.settings)) return checkServerHealth({ forceRefresh: true });
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  const checkId = ++state.healthCheckId;
  els.btnStatusDot.disabled = true;
  setConnectionStatus('checking', t('sp.reconnecting'));

  const callReconnect = async () => {
    const res = await companionFetch(baseUrl, '/api/reconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: state.settings.agentId || 'antigravity',
        model: getEffectiveModel(),
        effort: state.settings.effort || '',
      }),
      cache: 'no-store',
    });
    if (res.status === 404) {
      const fallback = await companionFetch(baseUrl, '/api/health?refresh=1', { cache: 'no-store' });
      if (!fallback.ok) throw new Error(`HTTP ${fallback.status}`);
      return fallback.json();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  let health = null;
  try {
    try {
      health = await callReconnect();
    } catch {
      if (checkId === state.healthCheckId && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) {
        setConnectionStatus('checking', t('sp.waking'));
        try {
          const wakeRes = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' });
          if (wakeRes?.ok) {
            health = await callReconnect();
          }
        } catch {
          // fall through
        }
      }
    }

    if (checkId !== state.healthCheckId) return false;
    const isReady = applyHealthResponse(health);
    if (!silent) {
      if (isReady) {
        showToast(t('sp.reconnectedToast', { agent: getActiveAgentDisplayName() }), 'success');
      } else if (!health) {
        showToast(t('sp.unreachableToast'), 'error');
      } else {
        showToast(els.alertStripText.textContent || t('sp.needsSetupToast'), 'info');
      }
    }
    return isReady;
  } finally {
    els.btnStatusDot.disabled = false;
  }
}

function candidateNeedsPageTarget(draft) {
  return draft?.candidate?.mode === 'manual' && draft.candidate.pageCount > (draft.pageTarget ?? 1);
}

function canSaveCandidatePdf(draft, version) {
  return Boolean(draft?.candidate && draft.candidate.review?.kind !== 'job-gaps' &&
    !draft.candidate.conflict && !candidateNeedsPageTarget(draft) &&
    version === activeDraftVersion(draft));
}

function renderActiveDraftStrip() {
  const result = state.lastResult;
  const candidate = result?.candidate;
  const needsPageTarget = candidateNeedsPageTarget(result);
  const gaps = candidate?.review?.kind === 'job-gaps';
  const zh = gaps && (isZh() || candidate.review.zh);
  els.candidateStrip.hidden = !candidate;
  els.btnPreviewCandidate.textContent = zh ? '预览' : t('common.preview');
  els.btnApplyCandidate.textContent = zh ? '确认应用' : gaps ? t('sp.confirmChanges') : t('common.apply');
  els.btnDiscardCandidate.textContent = zh ? '放弃' : t('common.discard');
  els.candidateLabel.textContent = zh ? '扬长避短 · 待确认' : gaps ? t('sp.jobGapsReviewPdf') : t('sp.changesReadyForReview');
  if (gaps && state.displayedGapPreview?.candidateId !== candidate.id) {
    els.candidateLabel.textContent = zh ? '请先打开 PDF 预览' : t('sp.openPdfToConfirm');
  }
  if (candidate?.conflict) els.candidateLabel.textContent = zh ? '预览已失效，请放弃后重试' : t('sp.draftChangedReview');
  else if (needsPageTarget) els.candidateLabel.textContent = t('sp.choosePageTargetInPreview');
  els.btnApplyCandidate.hidden = needsPageTarget;
  if (!result) {
    els.btnOpenPreview.hidden = true;
    els.btnSavePdf.hidden = true;
    els.draftStrip.hidden = true;
    els.btnGenerate.textContent = t('sp.generateResume');
    setBusy(Boolean(state.activeAbortController));
    return;
  }

  const revisions = Array.isArray(result.revisions) ? result.revisions : [];
  const activeVersion = activeDraftVersion(result);
  if (state.viewingVersion !== activeVersion && !revisions.some((r) => r.version === state.viewingVersion)) {
    state.viewingVersion = activeVersion;
  }
  const { pdf, tex } = draftViewAssets(result, state.viewingVersion);
  els.btnOpenPreview.hidden = !pdf && !tex;
  const savesCandidate = canSaveCandidatePdf(result, state.viewingVersion);
  els.btnSavePdf.hidden = !pdf && !savesCandidate;
  els.btnSavePdf.textContent = t('common.savePdf');
  if (savesCandidate) els.btnSavePdf.textContent = t('common.saveDownloadPdf');
  else if (candidate) els.btnSavePdf.textContent = t('sp.saveVersionPdf', { version: state.viewingVersion });
  els.btnGenerate.textContent = t('sp.regenerateFresh');
  els.draftStrip.hidden = false;
  const viewedRevision = revisions.find(({ version }) => version === state.viewingVersion);
  const pageCount = viewedRevision?.pageCount ?? result.pageCount;
  const overfullCount = viewedRevision?.overfullHboxCount ?? result.overfullHboxCount ?? 0;
  const warn = overfullCount > 0 ? t('sp.overfullSuffix', { count: overfullCount }) : '';
  const pageTarget = result.pageTarget ?? 1;
  els.draftPageCount.textContent = pdf ? t('sp.pageShort', { count: pageCount ?? 1, warn }) : tex ? t('sp.latexOnly') : t('sp.noPreview');
  els.draftPageCount.classList.toggle('is-warn', Boolean(pdf && pageCount > pageTarget));
  els.draftPageBadge.hidden = Boolean(result.readOnly || !result.resumeId);
  const targets = [...new Set([1, 2, pageTarget, pageCount].filter((number) => Number.isInteger(number) && number > 0))];
  els.draftPageBadge.replaceChildren(...targets.map((number) => new Option(
    number === 1 ? t('sp.onePageTarget') : t('sp.pagesAllowed', { count: number }), String(number), false, number === pageTarget,
  )));

  els.revisionBar.hidden = revisions.length <= 1;
  els.revisionBar.replaceChildren();
  for (const rev of revisions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rev-pill';
    btn.textContent = `v${rev.version}`;
    btn.setAttribute('aria-pressed', String(rev.version === state.viewingVersion));
    btn.addEventListener('click', async () => {
      const token = state.sessionToken;
      state.viewingVersion = rev.version;
      renderActiveDraftStrip();
      await persistActiveSession();
      if (state.sessionToken !== token || state.viewingVersion !== rev.version) return;
      const { pdf, tex } = draftViewAssets(state.lastResult, rev.version);
      if (!pdf && !tex) return;
      await publishPreviewSession({
        result: state.lastResult,
        viewingVersion: rev.version,
        status: 'ready',
      });
    });
    els.revisionBar.append(btn);
  }

  els.btnRestoreRevision.hidden = !canRestoreViewingRevision();
  if (!els.btnRestoreRevision.hidden) {
    els.btnRestoreRevision.textContent = t('common.restoreAsLatest');
  }
  setBusy(Boolean(state.activeAbortController));
}

function canRestoreViewingRevision() {
  const result = state.lastResult;
  if (!result || result.readOnly || !state.viewingVersion || state.viewingVersion === activeDraftVersion(result)) return false;
  const revision = Array.isArray(result.revisions) && result.revisions.find(({ version }) => version === state.viewingVersion);
  return Boolean(revision && revision.hasPdf !== false && revision.hasTex !== false);
}

function editorRestriction() {
  const result = state.lastResult;
  if (result?.readOnly) return t('sp.archiveReadOnly');
  if (!result || !state.viewingVersion || state.viewingVersion === activeDraftVersion(result)) return '';
  const current = t('sp.returnToVersion', { version: activeDraftVersion(result) });
  return canRestoreViewingRevision() ? t('sp.returnToVersionRestore', { current, viewing: state.viewingVersion }) : `${current}.`;
}

async function changePageTarget() {
  const draft = state.lastResult;
  if (!draft?.resumeId || draft.readOnly) return;
  const serverUrl = currentResumeServerUrl();
  const pageTarget = Number(els.draftPageBadge.value);
  els.draftPageBadge.disabled = true;
  try {
    const response = await companionFetch(serverUrl, `/api/resumes/${draft.resumeId}/page-target`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageTarget, baseVersion: activeDraftVersion(draft) }),
    });
    const updated = await response.json();
    if (!response.ok) throw new Error(updated.error || t('sp.couldNotSetPageTarget'));
    if (state.lastResult === draft && currentResumeServerUrl() === serverUrl) {
      const candidate = draft.candidate && (draft.candidate.mode !== 'manual' || draft.candidate.review?.kind === 'job-gaps') && updated.pageTarget !== draft.pageTarget
        ? { ...draft.candidate, conflict: true } : draft.candidate;
      state.lastResult = { ...draft, pageTarget: updated.pageTarget, candidate };
      addCommand(t('sp.setPageTargetCommand', {
        count: updated.pageTarget,
        unit: updated.pageTarget === 1 ? t('sp.pageUnitOne') : t('sp.pageUnitMany'),
      }));
      renderChatThread();
      await persistActiveSession();
      await publishPreviewSession({ result: state.lastResult, viewingVersion: state.viewingVersion, status: 'ready' });
    }
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    renderActiveDraftStrip();
  }
}

async function changeCandidate(action, { download = false } = {}) {
  const draft = state.lastResult;
  const candidate = draft?.candidate;
  if (!candidate || state.mutatingCandidate || state.activeAbortController) return;
  if (action === 'apply' && (candidate.conflict || candidateNeedsPageTarget(draft))) return;
  const serverUrl = currentResumeServerUrl();
  const token = state.sessionToken;
  const isCurrentDraft = () => token === state.sessionToken &&
    serverUrl === currentResumeServerUrl() && sameDraftIdentity(draft, state.lastResult);
  state.mutatingCandidate = true;
  renderActiveDraftStrip();
  try {
    const fields = { candidateId: candidate.id };
    if (action === 'apply' && candidate.review?.kind === 'job-gaps') {
      if (download || !await validateActiveJobCapture()) return;
      const jd = els.jdTextarea.value;
      Object.assign(fields, await jobGapConfirmation(candidate, jd, state.displayedGapPreview));
      if (!isCurrentDraft() || state.lastResult?.candidate?.id !== candidate.id ||
          state.viewingVersion !== candidate.baseVersion || els.jdTextarea.value !== jd) return;
    }
    const result = await candidateAction(serverUrl, draft.resumeId, action, fields);
    if (action === 'discard') {
      if (!isCurrentDraft()) return;
      state.lastResult = { ...state.lastResult, candidate: null };
      addCommand(reviewActivityText('discard'));
      renderChatThread();
      await persistActiveSession();
      await publishPreviewSession({ result: state.lastResult, status: 'ready' });
      return;
    }

    const { revision } = result;
    if (!sameDraftIdentity(draft, result.draft) || !Number.isSafeInteger(revision?.version) || revision.version < 1) {
      throw new Error(t('sp.couldNotVerifySavedRev'));
    }
    const url = `${serverUrl}${resumeFilePath(draft.resumeId, 'pdf', revision.version)}`;
    const filename = revision.pdfFilename || result.draft.pdfFilename;
    const folder = await autoExportPdf(url, filename, { notifyFailure: !download });
    if (isCurrentDraft()) addCommand(reviewActivityText('apply', { version: revision.version }));
    if (download && folder?.saved) {
      if (isCurrentDraft()) addCommand(reviewActivityText('savePdf', { version: revision.version }));
      showToast(t('sp.savedToFolderToast', { filename: folder.filename, folder: folder.folderName }), 'success');
    } else if (download) {
      await triggerSaveAsDialog(url, filename, {
        version: revision.version, token, failureMessage: t('sp.savedRevDownloadFailed', { version: revision.version }),
      });
    }

    if (isCurrentDraft()) {
      await applyDraftResult({ ...result.draft, candidate: result.candidate }, serverUrl, {
        mySessionToken: token, intent: 'edit', exportToFolder: false,
      });
    }
  } catch (error) {
    showToast(error.message, 'error');
    if (isCurrentDraft()) void refreshActiveResume();
  } finally {
    state.mutatingCandidate = false;
    renderActiveDraftStrip();
  }
}

/**
 * Safely render simple plain-text / bullet / bold / inline-code prose without innerHTML.
 */
function renderFormattedText(container, rawText) {
  const lines = String(rawText || '').split('\n');
  let listEl = null;
  let listTag = null;

  const appendInline = (parent, line) => {
    const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
    let last = 0;
    let match;
    while ((match = tokenRe.exec(line)) !== null) {
      if (match.index > last) {
        parent.append(document.createTextNode(line.slice(last, match.index)));
      }
      const token = match[0];
      if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        parent.append(strong);
      } else {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        parent.append(code);
      }
      last = match.index + token.length;
    }
    if (last < line.length) {
      parent.append(document.createTextNode(line.slice(last)));
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      listEl = null;
      listTag = null;
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) {
      listEl = null;
      listTag = null;
      container.append(document.createElement('hr'));
      continue;
    }
    const headingMatch = trimmed.match(/^#{1,4}\s+(.*)$/);
    if (headingMatch) {
      listEl = null;
      listTag = null;
      const h = document.createElement('h3');
      appendInline(h, headingMatch[1]);
      container.append(h);
      continue;
    }
    const ulMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (ulMatch) {
      if (!listEl || listTag !== 'ul') {
        listEl = document.createElement('ul');
        listTag = 'ul';
        container.append(listEl);
      }
      const li = document.createElement('li');
      appendInline(li, ulMatch[1]);
      listEl.append(li);
      continue;
    }
    const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      if (!listEl || listTag !== 'ol') {
        listEl = document.createElement('ol');
        listTag = 'ol';
        container.append(listEl);
      }
      const li = document.createElement('li');
      appendInline(li, olMatch[1]);
      listEl.append(li);
      continue;
    }
    listEl = null;
    listTag = null;
    const p = document.createElement('p');
    appendInline(p, trimmed);
    container.append(p);
  }
}

function scrollChatToBottom() {
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function renderEmptyWelcome() {
  const frag = document.createDocumentFragment();
  const hasDraft = Boolean(state.lastResult);

  if (state.clearedChatUndo) {
    const banner = document.createElement('div');
    banner.className = 'chat-undo-banner';
    banner.setAttribute('role', 'status');

    const msg = document.createElement('span');
    msg.textContent = hasDraft ? t('sp.chatClearedIntact') : t('sp.chatCleared');

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'btn btn-secondary btn-xs chat-undo-btn';
    undoBtn.textContent = t('sp.undo');
    undoBtn.addEventListener('click', async () => {
      if (state.activeAbortController || !state.clearedChatUndo) return;
      state.sessionKey = state.clearedChatUndo.sessionKey;
      state.messages = state.clearedChatUndo.messages;
      state.clearedChatUndo = null;
      renderChatThread();
      await persistActiveSession();
      announceScreenReader(t('sp.chatRestoredSr'));
      els.chatInput.focus();
    });

    banner.append(msg, undoBtn);
    frag.append(banner);
  }

  const empty = document.createElement('div');
  empty.className = 'chat-empty';

  const heading = document.createElement('p');
  heading.className = 'chat-empty-title';
  heading.textContent = hasDraft ? t('sp.readyToRefine') : t('sp.readyToTailor');

  const suggestions = document.createElement('div');
  suggestions.className = 'chat-suggestions';
  suggestions.setAttribute('role', 'group');
  suggestions.setAttribute('aria-label', t('sp.suggestedPromptsAria'));

  const prompts = hasDraft
    ? [
      t('sp.promptTighten'),
      t('sp.promptKeywords'),
      t('sp.promptMetrics'),
    ]
    : [
      t('sp.promptAssessFit'),
      t('sp.promptTopSkills'),
      t('sp.promptSuggestEdits'),
    ];

  for (const promptText of prompts) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'suggestion-chip';
    chip.textContent = promptText;
    chip.addEventListener('click', () => {
      if (els.chatInput.readOnly) return;
      els.chatInput.value = promptText;
      updateComposerExperienceAction();
      els.chatInput.focus();
      els.chatInput.setSelectionRange(promptText.length, promptText.length);
    });
    suggestions.append(chip);
  }

  empty.append(heading, suggestions);
  frag.append(empty);
  els.chatMessages.replaceChildren(frag);
}

function appendSaveExperience(container, outcome) {
  const token = outcome.saveExperience;
  const feedback = document.createElement('p');
  feedback.setAttribute('role', 'status');
  if (outcome.experienceSaved) {
    feedback.textContent = t('sp.experienceSaved');
    container.append(feedback);
    return;
  }

  const preview = document.createElement('p');
  if (typeof outcome.saveExperienceText === 'string' && outcome.saveExperienceText) {
    preview.textContent = t('sp.experienceToSave', { text: outcome.saveExperienceText });
    container.append(preview);
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-xs msg-save-experience';
  button.textContent = t('sp.saveExperience');
  button.disabled = state.savingExperiences.has(token);
  button.addEventListener('click', async () => {
    if (state.savingExperiences.has(token)) return;
    const { sessionKey } = state;
    state.savingExperiences.add(token);
    button.disabled = true;
    feedback.textContent = t('sp.savingExperience');
    try {
      const response = await companionFetch(normalizeServerUrl(state.settings.serverUrl), '/api/chat/experience', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        body: JSON.stringify({ token, sessionKey }),
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404 || response.status === 409) {
        feedback.textContent = t('sp.experienceExpired');
        return;
      }
      if (!response.ok || (await response.json()).ok !== true) throw new Error('Save failed');
      outcome.experienceSaved = true;
      preview.remove();
      button.remove();
      feedback.textContent = t('sp.experienceSaved');
      if (sessionKey === state.sessionKey) await persistActiveSession();
    } catch {
      feedback.textContent = t('sp.experienceSaveError');
    } finally {
      state.savingExperiences.delete(token);
      button.disabled = false;
      if (sessionKey === state.sessionKey && !feedback.isConnected) renderChatThread();
    }
  });
  container.append(button, feedback);
}

function draftFeedback(text) {
  if (state.activeAbortController || editorRestriction()) return;
  const draft = els.chatInput.value;
  const trimmed = draft.trimEnd();
  const suggestion = text.trimEnd();
  const alreadyDrafted = trimmed === suggestion || trimmed.endsWith(`\n${suggestion}`);
  if (!alreadyDrafted) {
    els.chatInput.value = draft ? `${draft}${draft.endsWith('\n') ? '' : '\n'}${text}` : text;
    els.chatInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
  els.chatInput.focus();
  els.chatInput.setSelectionRange(els.chatInput.value.length, els.chatInput.value.length);
}

const applyButtonSyncers = new WeakMap();
const reviewFields = new WeakMap();
const pendingReviewRequests = new WeakSet();

// A panel refresh can tear down a queued Chrome session write before it finishes.
// Keep the last authoring inputs in this panel's page session for that transition.
const RELOAD_REVIEW_DRAFTS = 'resumeReviewInputs';
window.addEventListener('pagehide', () => {
  const drafts = state.messages.filter((msg) => msg.confirmToken).map((msg) => [
    msg.confirmToken, {
      wordingDrafts: msg.wordingDrafts,
      shortenDrafts: msg.shortenDrafts,
      unchecked: (msg.editOutcomes || []).filter((item) => item.selected === false).map((item) => item.operationId),
    },
  ]);
  try {
    sessionStorage.setItem(RELOAD_REVIEW_DRAFTS, JSON.stringify(Object.fromEntries(drafts)));
  } catch {
    // The regular Chrome session write also stores these inputs.
  }
});

function restoreReviewInputs(messages) {
  try {
    const drafts = JSON.parse(sessionStorage.getItem(RELOAD_REVIEW_DRAFTS) || '{}');
    for (const msg of messages) {
      const draft = msg.confirmToken && drafts[msg.confirmToken];
      if (!draft) continue;
      msg.wordingDrafts = draft.wordingDrafts;
      msg.shortenDrafts = draft.shortenDrafts;
      for (const item of msg.editOutcomes || []) {
        if (item.operationId && item.status === 'needs_confirm') item.selected = !draft.unchecked.includes(item.operationId);
      }
      delete drafts[msg.confirmToken];
    }
    sessionStorage.setItem(RELOAD_REVIEW_DRAFTS, JSON.stringify(drafts));
  } catch {
    // Chrome session storage remains the source for reopened side panels.
  }
}

function syncReviewControls(msg) {
  const controls = reviewFields.get(msg);
  if (controls) controls.disabled = pendingReviewRequests.has(msg) || Boolean(state.activeAbortController || editorRestriction());
  applyButtonSyncers.get(msg)?.();
}

function updateWordingDraft(msg, item, value) {
  msg.wordingDrafts ||= {};
  if (value === item.text) delete msg.wordingDrafts[item.operationId];
  else msg.wordingDrafts[item.operationId] = value;
  syncReviewControls(msg);
  void persistActiveSession();
}

function beginReviewRequest(msg) {
  if (!msg.confirmToken || state.activeAbortController || editorRestriction() || pendingReviewRequests.has(msg)) return false;
  pendingReviewRequests.add(msg);
  syncReviewControls(msg);
  return true;
}

function endReviewRequest(msg) {
  pendingReviewRequests.delete(msg);
  syncReviewControls(msg);
}

async function showReviewRequestError(msg, response, data, feedback) {
  const message = data?.error || t('sp.companionHttpRetry', { status: response.status });
  if (feedback) feedback.textContent = message;
  if (data?.code === 'RESUME_VERSION_CONFLICT') {
    msg.versionConflict = true;
    msg.reviewError = message;
    void refreshActiveResume();
  } else if (['RESUME_PREVIEW_SUPERSEDED', 'RESUME_TARGET_CHANGED', 'RESUME_CONFIRM_UNAVAILABLE'].includes(data?.code)) {
    msg.reviewUnavailable = true;
    msg.reviewError = message;
  } else return;
  renderChatThread();
  await persistActiveSession();
}

async function applyDraftResult(donePayload, baseUrl, {
  mySessionToken = state.sessionToken,
  intent = 'edit',
  exportToFolder = intent === 'edit' || (intent === 'generate' && activeDraftVersion(donePayload) === 1),
  existingMessage = null,
  remainingConfirmToken = '',
  remainingOverflowEditable = false,
  remainingShortenTargets = [],
} = {}) {
  if (state.sessionToken !== mySessionToken) return;
  if (!sameDraftIdentity(state.lastResult, donePayload) || currentResumeServerUrl() !== baseUrl ||
      compareDraftRevisions(donePayload, state.lastResult) >= 0) {
    state.lastResult = donePayload;
    state.resumeId = donePayload.resumeId || '';
    state.resumeServerUrl = baseUrl;
    state.viewingVersion = activeDraftVersion(donePayload);
  }

  if (donePayload.companyName) {
    els.companyInput.value = donePayload.companyName;
  }
  if (donePayload.jobTitle) {
    els.jobTitleInput.value = donePayload.jobTitle;
  }
  updateJobDisplay();
  renderActiveDraftStrip();

  const version = activeDraftVersion(donePayload);
  const fullDownloadUrl = `${baseUrl}${draftPdfPath(donePayload, version)}`;
  const folderExport = exportToFolder ? await autoExportDraft(baseUrl, donePayload, version) : null;

  if (state.sessionToken !== mySessionToken) return;

  const summaryText =
    donePayload.reply ||
    (donePayload.changeSummary?.length
      ? donePayload.changeSummary.map((c) => `- ${c}`).join('\n')
      : donePayload.editOutcomes?.length ? '' : t('sp.generatedFallback', { filename: donePayload.pdfFilename, pages: donePayload.pageCount ?? 1 }));

  if (existingMessage) {
    existingMessage.intent = intent;
    existingMessage.text = summaryText;
    existingMessage.result = donePayload;
    existingMessage.editOutcomes = donePayload.editOutcomes;
    existingMessage.missingKeywords = donePayload.missingKeywords || [];
    existingMessage.impactGaps = donePayload.impactGaps || [];
    existingMessage.versionConflict = false;
    delete existingMessage.extraShortens;
    delete existingMessage.shortenDrafts;
    delete existingMessage.wordingDrafts;
    delete existingMessage.reviewError;
    delete existingMessage.reviewUnavailable;
    if (remainingConfirmToken) {
      existingMessage.confirmToken = remainingConfirmToken;
      existingMessage.overflowEditable = Boolean(remainingOverflowEditable);
      existingMessage.shortenTargets = Array.isArray(remainingShortenTargets) ? remainingShortenTargets : [];
    } else {
      delete existingMessage.confirmToken;
      delete existingMessage.overflowEditable;
      delete existingMessage.overflowCandidates;
      delete existingMessage.shortenTargets;
    }
  } else {
    state.messages.push({
      role: 'assistant',
      intent,
      text: summaryText,
      result: donePayload,
      editOutcomes: donePayload.editOutcomes,
      missingKeywords: donePayload.missingKeywords || [],
      impactGaps: donePayload.impactGaps || [],
    });
  }
  renderChatThread();
  await persistActiveSession();
  if (state.sessionToken !== mySessionToken) return;

  await publishPreviewSession({
    viewingVersion: state.viewingVersion,
    status: 'ready',
    progress: 100,
    statusMessage: '',
    bumpNonce: true,
  });

  if (state.settings.autoSaveAs && !state.folder?.handle && !folderExport && intent === 'generate' && !state.browsingResumes) {
    await triggerSaveAsDialog(fullDownloadUrl, donePayload.pdfFilename);
  }
}

async function runPreviewConfirm(msg, { repreviewOnLatest = false, feedback } = {}) {
  if (msg.reviewUnavailable || !beginReviewRequest(msg)) return;
  const token = msg.confirmToken;
  const mySessionToken = state.sessionToken;
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  try {
    const edits = Object.entries(msg.wordingDrafts || {}).map(([operationId, text]) => ({ operationId, text }));
    const options = (msg.editOutcomes || []).filter((item) => item.status === 'needs_confirm' && item.operationId);
    const selected = options.filter((item) => item.selected !== false).map((item) => item.operationId);
    if (options.length && !selected.length) throw new Error(t('sp.selectChangeBeforeRepreview'));
    if (edits.some(({ text }) => !text.trim())) throw new Error(t('sp.enterWordingBeforeRepreview'));
    const body = { token, sessionKey: state.sessionKey, edits, repreviewOnLatest };
    if (selected.length && selected.length < options.length) body.selectedOperationIds = selected;
    if (msg.shortenDrafts) {
      const targets = new Map((msg.shortenTargets || []).map((target) => [target.targetId, target.text]));
      body.extraShortens = Object.entries(msg.shortenDrafts)
        .filter(([targetId, text]) => text.trim() !== targets.get(targetId)?.trim())
        .map(([targetId, text]) => ({ targetId, text }));
      if (body.extraShortens.some(({ text }) => !text.trim())) throw new Error(t('sp.enterShortenOrKeep'));
    }
    if (feedback) feedback.textContent = t('sp.checkingOnePageLayout');
    const response = await companionFetch(baseUrl, '/api/chat/preview-confirm', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
      body: JSON.stringify(body), signal: AbortSignal.timeout(45_000),
    });
    const data = await response.json().catch(() => null);
    if (state.sessionToken !== mySessionToken || msg.confirmToken !== token) return;
    if (!response.ok || !data) {
      await showReviewRequestError(msg, response, data, feedback);
      return;
    }
    if (!data.confirmToken || (!data.ok && !data.overflow)) throw new Error(t('sp.incompletePreviewError'));
    msg.confirmToken = data.confirmToken;
    msg.versionConflict = false;
    delete msg.reviewError;
    delete msg.wordingDrafts;
    delete msg.shortenDrafts;
    if (Array.isArray(data.editOutcomes)) msg.editOutcomes = data.editOutcomes;
    if (Array.isArray(data.shortenTargets)) msg.shortenTargets = data.shortenTargets;
    if (Array.isArray(data.extraShortens)) msg.extraShortens = data.extraShortens;
    msg.overflowEditable = Boolean(data.overflow);
    if (data.overflow) {
      msg.overflowCandidates = data.overflowCandidates;
      msg.text = data.message || t('sp.stillOverOnePage');
    } else {
      msg.intent = msg.result ? 'edit' : 'confirm';
      delete msg.overflowCandidates;
      msg.text = t('sp.previewFitsOnePage');
    }
    renderChatThread();
    await persistActiveSession();
  } catch (error) {
    if (feedback) feedback.textContent = error?.message || t('sp.repreviewFailed');
  } finally {
    endReviewRequest(msg);
  }
}

async function runDiscardConfirm(msg, feedback) {
  if (!beginReviewRequest(msg)) return;
  const token = msg.confirmToken;
  const mySessionToken = state.sessionToken;
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  try {
    if (!msg.reviewUnavailable) {
      const response = await companionFetch(baseUrl, '/api/chat/discard-confirm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
        body: JSON.stringify({ token, sessionKey: state.sessionKey }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        if (!['RESUME_PREVIEW_SUPERSEDED', 'RESUME_CONFIRM_UNAVAILABLE'].includes(data?.code)) {
          if (feedback) feedback.textContent = data?.error || t('sp.discardPreviewFailed');
          return;
        }
      }
    }
    if (state.sessionToken !== mySessionToken || msg.confirmToken !== token) return;
    delete msg.confirmToken;
    delete msg.overflowEditable;
    delete msg.overflowCandidates;
    delete msg.shortenTargets;
    delete msg.extraShortens;
    delete msg.wordingDrafts;
    delete msg.shortenDrafts;
    delete msg.reviewUnavailable;
    delete msg.reviewError;
    msg.versionConflict = false;
    if (Array.isArray(msg.editOutcomes)) {
      msg.editOutcomes = msg.editOutcomes.map((item) => item?.status === 'needs_confirm'
        ? { ...item, status: 'discarded', message: t('sp.discardedWithoutSaving') } : item);
    }
    if (!msg.result) {
      msg.intent = 'discarded';
      msg.text = t('sp.discardedPendingChanges');
    }
    addCommand(reviewActivityText('discard'));
    renderChatThread();
    await persistActiveSession();
  } catch (error) {
    if (feedback) feedback.textContent = error?.message || t('sp.discardError');
  } finally {
    endReviewRequest(msg);
  }
}

function appendReviewRecovery(actions, msg) {
  if (!msg.reviewUnavailable) return;
  const reuse = document.createElement('button');
  reuse.type = 'button';
  reuse.className = 'btn btn-secondary btn-xs';
  reuse.textContent = t('sp.continueInChat');
  reuse.addEventListener('click', () => {
    const candidates = msg.overflowCandidates || (msg.editOutcomes || []).filter((item) => item.status === 'needs_confirm' && item.operationId);
    const unchecked = new Set((msg.editOutcomes || []).filter((item) => item.selected === false).map((item) => item.operationId));
    const lines = candidates.filter((item) => !unchecked.has(item.operationId))
      .map((item) => `${item.target || 'Resume'}: ${msg.wordingDrafts?.[item.operationId] ?? item.text}`);
    const shortens = msg.shortenDrafts ?? Object.fromEntries((msg.extraShortens || []).map((item) => [item.targetId, item.text]));
    for (const item of msg.shortenTargets || []) {
      const wording = shortens[item.targetId];
      if (wording && wording !== item.text) lines.push(`Shorten “${item.text}” to “${wording}”.`);
    }
    if (lines.length) draftFeedback(lines.join('\n'));
  });
  actions.append(reuse);
}

const fitInstruction = 'Fit this edit on one page. If my request allows it, merge the change into a related bullet in the same role. Tighten other bullets where needed and preserve the facts.';

function appendFitRetry(container, msg) {
  if (msg !== state.messages.at(-1)) return;
  const prior = state.messages.slice(0, -1).findLast(({ role }) => role === 'user');
  if (!prior?.text || prior.text.endsWith(fitInstruction)) return;
  const actions = document.createElement('div');
  actions.className = 'msg-fit-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-primary btn-xs';
  button.textContent = t('sp.retryFitOnePage');
  button.disabled = Boolean(state.activeAbortController || editorRestriction());
  button.addEventListener('click', () => {
    void handleChatSubmit(new Event('submit'), {
      text: `${prior.text}\n\n${fitInstruction}`,
      displayText: t('sp.retryFitDisplayText'),
    });
  });
  actions.append(button);
  container.append(actions);
}

const expandedMessageDetails = new WeakSet();

function appendMessageDetails(container, msg, title) {
  const details = document.createElement('details');
  details.className = 'msg-details';
  details.open = expandedMessageDetails.has(msg);
  const summary = document.createElement('summary');
  summary.textContent = title;
  details.addEventListener('toggle', () => {
    if (details.open) expandedMessageDetails.add(msg);
    else expandedMessageDetails.delete(msg);
  });
  details.append(summary);
  container.append(details);
  return details;
}

function appendOverflowEditor(container, msg) {
  const token = msg.confirmToken;
  if (!token || !msg.overflowEditable) return;
  const panel = document.createElement('div');
  panel.className = 'msg-edit-overflow-panel';

  const candidates = Array.isArray(msg.overflowCandidates) && msg.overflowCandidates.length
    ? msg.overflowCandidates
    : (Array.isArray(msg.editOutcomes)
      ? msg.editOutcomes.filter((o) => o && o.status === 'needs_confirm' && o.operationId)
      : []);


  for (const item of candidates) {
    const box = document.createElement('div');
    box.className = 'msg-edit-overflow-item';
    const label = document.createElement('label');
    label.textContent = t('sp.editWordingLabel', { target: item.target || t('common.resume') });
    const textarea = document.createElement('textarea');
    textarea.className = 'msg-edit-textarea';
    textarea.value = msg.wordingDrafts?.[item.operationId] ?? item.text ?? '';
    textarea.setAttribute('aria-label', label.textContent);
    textarea.addEventListener('input', () => updateWordingDraft(msg, item, textarea.value));
    box.append(label, textarea);
    panel.append(box);
  }

  const shortenAreas = new Map();
  msg.shortenDrafts ||= Object.fromEntries((msg.extraShortens || []).map((s) => [s.targetId, s.text]));
  const shortenTargets = Array.isArray(msg.shortenTargets) ? msg.shortenTargets : [];
  if (shortenTargets.length) {
    const shortenWrap = document.createElement('div');
    shortenWrap.className = 'msg-edit-shorten-list';
    const title = document.createElement('p');
    title.className = 'msg-edit-shorten-title';
    title.textContent = t('sp.shortenExistingBullet');
    const choices = document.createElement('select');
    choices.setAttribute('aria-label', title.textContent);
    choices.add(new Option(t('sp.chooseBullet'), ''));
    const editorsHost = document.createElement('div');
    editorsHost.className = 'msg-edit-shorten-list';

    const mountShortenEditor = (target, initialText) => {
      if (shortenAreas.has(target.targetId)) return;
      const box = document.createElement('div');
      box.className = 'msg-edit-overflow-item';
      const label = document.createElement('label');
      label.textContent = t('sp.shortenBulletLabel', { label: target.label });
      const textarea = document.createElement('textarea');
      textarea.className = 'msg-edit-textarea';
      textarea.value = initialText ?? target.text;
      textarea.setAttribute('aria-label', label.textContent);
      textarea.addEventListener('input', () => {
        msg.shortenDrafts[target.targetId] = textarea.value;
        void persistActiveSession();
      });
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn btn-ghost btn-xs';
      removeBtn.textContent = t('sp.keepOriginal');
      removeBtn.addEventListener('click', () => {
        shortenAreas.delete(target.targetId);
        delete msg.shortenDrafts[target.targetId];
        void persistActiveSession();
        box.remove();
      });
      shortenAreas.set(target.targetId, textarea);
      box.append(label, textarea, removeBtn);
      editorsHost.append(box);
    };

    for (const target of shortenTargets) {
      if (Object.hasOwn(msg.shortenDrafts, target.targetId)) {
        mountShortenEditor(target, msg.shortenDrafts[target.targetId]);
      }
      const snippet = target.text.length > 64 ? `${target.text.slice(0, 64)}…` : target.text;
      const organization = target.label.split(' · ')[1];
      choices.add(new Option(organization ? `${organization} — ${snippet}` : snippet, target.targetId));
    }
    choices.addEventListener('change', () => {
      const target = shortenTargets.find(({ targetId }) => targetId === choices.value);
      choices.value = '';
      if (!target || shortenAreas.has(target.targetId)) return;
      msg.shortenDrafts[target.targetId] = target.text;
      mountShortenEditor(target, target.text);
      shortenAreas.get(target.targetId)?.focus();
      void persistActiveSession();
    });
    shortenWrap.append(title, choices, editorsHost);
    panel.append(shortenWrap);
  }

  const actions = document.createElement('div');
  actions.className = 'msg-edit-confirm';
  const repreviewBtn = document.createElement('button');
  repreviewBtn.type = 'button';
  repreviewBtn.className = 'btn btn-primary btn-xs';
  repreviewBtn.textContent = msg.versionConflict ? t('sp.repreviewOnLatest') : t('sp.repreviewOnePageCheck');
  repreviewBtn.disabled = Boolean(msg.reviewUnavailable);
  const discardBtn = document.createElement('button');
  discardBtn.type = 'button';
  discardBtn.className = 'btn btn-ghost btn-xs';
  discardBtn.textContent = t('common.discard');
  const feedback = document.createElement('p');
  feedback.setAttribute('role', 'status');

  feedback.textContent = msg.reviewError || '';
  repreviewBtn.addEventListener('click', () => runPreviewConfirm(msg, { repreviewOnLatest: msg.versionConflict, feedback }));
  discardBtn.addEventListener('click', () => runDiscardConfirm(msg, feedback));
  actions.append(repreviewBtn);
  appendReviewRecovery(actions, msg);
  actions.append(discardBtn, feedback);
  panel.append(actions);
  container.append(panel);
}

function appendConfirmEditAction(container, msg) {
  const token = msg.confirmToken;
  if (!token) return;
  if (msg.intent !== 'confirm' && msg.intent !== 'edit') return;
  const confirmable = (Array.isArray(msg.editOutcomes) ? msg.editOutcomes : [])
    .filter((o) => o && o.status === 'needs_confirm' && o.operationId);
  if (msg.intent === 'edit' && !confirmable.length) return;

  const actions = document.createElement('div');
  actions.className = 'msg-edit-confirm';
  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.className = 'btn btn-primary btn-xs';
  const dirtyHint = document.createElement('p');
  dirtyHint.setAttribute('role', 'status');
  dirtyHint.textContent = t('sp.repreviewBeforeApplying');
  const selectedIds = () => confirmable.filter((o) => o.selected !== false).map((o) => o.operationId);
  const syncApplyButton = () => {
    const chosen = selectedIds();
    const dirty = Object.keys(msg.wordingDrafts || {}).length > 0;
    dirtyHint.hidden = !dirty || msg.reviewUnavailable;
    applyBtn.textContent = confirmable.length >= 2
      ? t('sp.applySelected', { count: chosen.length })
      : t('sp.applyToResume');
    applyBtn.disabled = Boolean(
      msg.reviewUnavailable || msg.versionConflict || dirty ||
      (confirmable.length >= 2 && chosen.length === 0),
    );
  };
  syncApplyButton();
  applyButtonSyncers.set(msg, syncApplyButton);

  const discardBtn = document.createElement('button');
  discardBtn.type = 'button';
  discardBtn.className = 'btn btn-ghost btn-xs';
  discardBtn.textContent = t('common.discard');

  const feedback = document.createElement('p');
  feedback.setAttribute('role', 'status');

  applyBtn.addEventListener('click', async () => {
    if (applyBtn.disabled || !beginReviewRequest(msg)) return;
    const chosen = selectedIds();
    if (confirmable.length >= 2 && !chosen.length) {
      feedback.textContent = t('sp.selectAtLeastOne');
      endReviewRequest(msg);
      return;
    }
    const mySessionToken = state.sessionToken;
    const baseUrl = normalizeServerUrl(state.settings.serverUrl);
    feedback.textContent = t('sp.savingVerifiedResume');
    const requestPayload = {
      token,
      sessionKey: state.sessionKey,
      ...(confirmable.length >= 2 && chosen.length < confirmable.length ? { selectedOperationIds: chosen } : {}),
    };
    try {
      const response = await companionFetch(baseUrl, '/api/chat/confirm-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(45_000),
      });
      const data = await response.json().catch(() => null);
      if (state.sessionToken !== mySessionToken) return;
      if (!response.ok || !data) {
        await showReviewRequestError(msg, response, data, feedback);
        return;
      }
      if (data.clarify) {
        msg.intent = 'clarify';
        msg.text = data.clarify.reply || '';
        msg.editOutcomes = data.clarify.editOutcomes || [];
        delete msg.confirmToken;
        renderChatThread();
        await persistActiveSession();
        return;
      }
      if (!data.ok || !data.result) throw new Error('Apply failed');
      addCommand(reviewActivityText('apply', { version: activeDraftVersion(data.result) }));
      await applyDraftResult(data.result, baseUrl, {
        mySessionToken,
        intent: data.result.intent || 'edit',
        existingMessage: msg,
        remainingConfirmToken: data.remainingConfirmToken || '',
        remainingOverflowEditable: Boolean(data.remainingOverflowEditable),
        remainingShortenTargets: data.remainingShortenTargets || [],
      });
    } catch (error) {
      feedback.textContent = error?.message || t('sp.applyEditFailed');
    } finally {
      endReviewRequest(msg);
    }
  });

  discardBtn.addEventListener('click', async () => {
    await runDiscardConfirm(msg, feedback);
  });

  actions.append(applyBtn, dirtyHint);
  appendReviewRecovery(actions, msg);
  if (msg.versionConflict && !msg.reviewUnavailable) {
    const latestBtn = document.createElement('button');
    latestBtn.type = 'button';
    latestBtn.className = 'btn btn-secondary btn-xs';
    latestBtn.textContent = t('sp.repreviewOnLatest');
    latestBtn.addEventListener('click', async () => {
      await runPreviewConfirm(msg, { repreviewOnLatest: true, feedback });
    });
    feedback.textContent = t('sp.resumeChangedSincePreview');
    actions.append(latestBtn);
  }
  if (msg.reviewError) feedback.textContent = msg.reviewError;
  actions.append(discardBtn, feedback);
  container.append(actions);
}

function appendEditOutcomes(container, msg, outcomes) {
  if (!outcomes.length) return;
  const canReply = msg === state.messages.at(-1);
  const statusLabels = {
    applied: t('sp.outcomeApplied'),
    rejected: t('sp.outcomeRejected'),
    needs_clarification: t('sp.outcomeNeedsClarification'),
    needs_confirm: t('sp.outcomeNeedsConfirm'),
    discarded: t('sp.outcomeDiscarded'),
  };
  const confirmableCount = outcomes.filter((o) => o && o.status === 'needs_confirm' && o.operationId).length;
  const showCheckboxes = Boolean(msg.confirmToken && !msg.overflowEditable && confirmableCount >= 2);
  const list = document.createElement('ul');
  list.className = 'msg-edit-outcomes';
  list.setAttribute('aria-label', t('sp.editOutcomesAria'));

  for (const outcome of outcomes) {
    if (!outcome || !Object.hasOwn(statusLabels, outcome.status)) continue;
    const row = document.createElement('li');
    const heading = document.createElement('p');
    heading.className = 'msg-edit-heading';

    if (showCheckboxes && outcome.status === 'needs_confirm' && outcome.operationId) {
      const checkWrap = document.createElement('label');
      checkWrap.className = 'msg-edit-check';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = outcome.selected !== false;
      checkbox.setAttribute('aria-label', t('sp.selectChangeAria', { target: outcome.target || t('common.resume') }));
      checkbox.addEventListener('change', () => {
        outcome.selected = checkbox.checked;
        void persistActiveSession();
        applyButtonSyncers.get(msg)?.();
      });
      checkWrap.append(checkbox);
      heading.append(checkWrap);
    }

    const badge = document.createElement('span');
    badge.className = 'msg-edit-status';
    badge.dataset.status = outcome.status;
    badge.textContent = statusLabels[outcome.status];
    if (msg.intent !== 'clarify' || outcome.status !== 'needs_clarification') heading.append(badge);
    const target = document.createElement('strong');
    target.textContent = typeof outcome.target === 'string' ? outcome.target : '';
    if (target.textContent && !(msg.intent === 'clarify' && target.textContent === 'Resume')) heading.append(target);

    const editableOp = !['delete_bullet', 'reorder_bullets'].includes(outcome.operation);
    let inlineEditorHost = null;
    if (msg.confirmToken && !msg.overflowEditable && outcome.status === 'needs_confirm' && outcome.operationId && editableOp) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-ghost btn-xs msg-edit-inline-btn';
      editBtn.textContent = t('common.edit');
      editBtn.addEventListener('click', () => {
        if (!inlineEditorHost) return;
        inlineEditorHost.hidden = !inlineEditorHost.hidden;
        if (!inlineEditorHost.hidden) {
          inlineEditorHost.querySelector('textarea')?.focus();
        }
      });
      heading.append(editBtn);
    }
    if (heading.childElementCount) row.append(heading);

    const originalQuote = (typeof outcome.originalText === 'string' && outcome.originalText.trim())
      || (typeof outcome.sourceQuote === 'string' && outcome.sourceQuote.trim())
      || '';
    if ((outcome.status === 'needs_confirm' || outcome.operation === 'delete_bullet') && originalQuote && originalQuote !== outcome.text) {
      const quoteEl = document.createElement('div');
      quoteEl.className = outcome.operation === 'delete_bullet' ? 'msg-edit-quote msg-edit-removed' : 'msg-edit-quote';
      const prefix = outcome.operation === 'delete_bullet' ? t('sp.quoteRemove') : outcome.originalText ? t('sp.quoteCurrent') : t('sp.quoteSource');
      renderFormattedText(quoteEl, `${prefix}${originalQuote}`);
      row.append(quoteEl);
    }

    const appliedWording = outcome.status === 'applied' || outcome.status === 'needs_confirm' || outcome.status === 'discarded'
      ? outcome.text
      : '';
    for (const detail of new Set([outcome.message, outcome.question, appliedWording])) {
      if (typeof detail !== 'string' || !detail.trim() || detail === msg.text) continue;
      if (detail === appliedWording && detail.includes('**')) {
        const block = document.createElement('div');
        renderFormattedText(block, detail);
        row.append(block);
      } else {
        const paragraph = document.createElement('p');
        paragraph.textContent = detail;
        row.append(paragraph);
      }
    }

    if (msg.confirmToken && !msg.overflowEditable && outcome.status === 'needs_confirm' && outcome.operationId && editableOp) {
      inlineEditorHost = document.createElement('div');
      inlineEditorHost.className = 'msg-edit-inline-editor';
      inlineEditorHost.hidden = !Object.hasOwn(msg.wordingDrafts || {}, outcome.operationId);
      const textarea = document.createElement('textarea');
      textarea.className = 'msg-edit-textarea';
      textarea.value = msg.wordingDrafts?.[outcome.operationId] ?? outcome.text ?? '';
      textarea.setAttribute('aria-label', t('sp.editWordingForAria', { target: outcome.target || t('common.resume') }));
      textarea.addEventListener('input', () => updateWordingDraft(msg, outcome, textarea.value));
      const inlineActions = document.createElement('div');
      inlineActions.className = 'msg-edit-inline-actions';
      const repreviewBtn = document.createElement('button');
      repreviewBtn.type = 'button';
      repreviewBtn.className = 'btn btn-secondary btn-xs';
      repreviewBtn.textContent = t('sp.repreview');
      repreviewBtn.disabled = Boolean(msg.reviewUnavailable || msg.versionConflict);
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost btn-xs';
      cancelBtn.textContent = t('common.cancel');
      const inlineStatus = document.createElement('p');
      inlineStatus.setAttribute('role', 'status');

      repreviewBtn.addEventListener('click', async () => {
        const nextText = textarea.value.trim();
        if (!nextText) {
          inlineStatus.textContent = t('sp.enterWordingBeforeRepreview');
          return;
        }
        await runPreviewConfirm(msg, { feedback: inlineStatus });
      });
      cancelBtn.addEventListener('click', () => {
        textarea.value = outcome.text || '';
        updateWordingDraft(msg, outcome, textarea.value);
        inlineStatus.textContent = '';
        inlineEditorHost.hidden = true;
      });
      inlineActions.append(repreviewBtn, cancelBtn, inlineStatus);
      inlineEditorHost.append(textarea, inlineActions);
      row.append(inlineEditorHost);
    }

    if (canReply && outcome.status === 'needs_clarification') {
      const choices = document.createElement('div');
      choices.className = 'msg-edit-choices';
      const appendChoice = (label, reply) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-secondary btn-xs';
        button.disabled = Boolean(state.activeAbortController || editorRestriction());
        button.textContent = label;
        button.addEventListener('click', () => draftFeedback(reply));
        choices.append(button);
      };
      for (const choice of Array.isArray(outcome.choices) ? outcome.choices : []) {
        const reply = choice?.text;
        if (typeof reply !== 'string' || !reply.trim()) continue;
        appendChoice(typeof choice.label === 'string' && choice.label.trim() ? choice.label : reply, reply);
      }
      if (choices.childElementCount) row.append(choices);
    }
    if (msg.result && outcome.status === 'applied' && typeof outcome.saveExperience === 'string' && outcome.saveExperience) {
      appendSaveExperience(row, outcome);
    }
    if (row.childElementCount) list.append(row);
  }
  if (list.childElementCount) container.append(list);
  appendConfirmEditAction(container, msg);
}

function createMessageElement(msg) {
  const wrap = document.createElement('article');
  wrap.className = msg.role === 'user' ? 'msg msg-user' : 'msg msg-assistant';

  if (msg.role === 'user') {
    if (msg.intent === 'command') wrap.classList.add('msg-command');
    wrap.textContent = msg.displayText || msg.text;
    return wrap;
  }

  const outcomes = Array.isArray(msg.editOutcomes) ? msg.editOutcomes : [];
  const overflow = msg.overflowEditable || (msg.intent === 'clarify' &&
    (outcomes.some((outcome) => outcome?.kind === 'layout') ||
      /^(?:Still over one page|The added text does not fit on one page|The verified edits need more room)/i.test(msg.text || '')));
  const savedEdit = msg.intent === 'edit' && msg.result && !msg.confirmToken;

  if (msg.intent) {
    const header = document.createElement('div');
    header.className = 'msg-header';
    const label = document.createElement('span');
    label.textContent = msg.result?.agentLabel || getActiveAgentDisplayName();

    const badge = document.createElement('span');
    badge.className = 'msg-intent';
    badge.dataset.intent = overflow ? 'clarify' : msg.intent;
    if (overflow) badge.textContent = t('sp.intentPageLimit');
    else if (msg.intent === 'qa') badge.textContent = t('sp.intentQa');
    else if (msg.intent === 'confirm') badge.textContent = t('sp.intentReviewEdit');
    else if (msg.intent === 'discarded') badge.textContent = t('sp.intentDiscarded');
    else if (msg.intent === 'clarify') badge.textContent = t('sp.intentNeedsClarification');
    else if (msg.intent === 'edit') badge.textContent = t('sp.intentUpdated', { version: msg.result?.activeVersion || 1 });
    else if (msg.intent === 'generate') badge.textContent = t('sp.intentGenerated', { version: msg.result?.activeVersion || 1 });
    else if (msg.intent === 'error') {
      badge.textContent = msg.errorCode === 'RESUME_EDITS_REJECTED' ? t('sp.intentEditNotApplied') : t('sp.intentError');
    }

    header.append(label, badge);
    wrap.append(header);
  }

  if (msg.text || overflow) {
    const body = document.createElement('div');
    body.className = 'msg-body';
    if (overflow) body.textContent = t('sp.needsMoreRoom');
    else renderFormattedText(body, msg.text);
    wrap.append(body);
  }
  if (overflow) appendFitRetry(wrap, msg);
  const detailOutcomes = overflow ? outcomes.filter((item) => item?.kind !== 'layout') : outcomes;
  const report = savedEdit && (outcomes.length || msg.missingKeywords?.length || msg.impactGaps?.length)
    ? appendMessageDetails(wrap, msg, t('sp.editDetails'))
    : wrap;
  let outcomeContainer = overflow && (msg.confirmToken || detailOutcomes.length)
    ? appendMessageDetails(wrap, msg, msg.confirmToken ? t('sp.adjustWordingManually') : t('sp.editDetails'))
    : report;
  if (msg.confirmToken) {
    const controls = document.createElement('fieldset');
    controls.className = 'msg-review-controls';
    controls.setAttribute('aria-label', t('sp.reviewProposedChangesAria'));
    reviewFields.set(msg, controls);
    outcomeContainer.append(controls);
    outcomeContainer = controls;
  }
  if (overflow && msg.confirmToken) appendOverflowEditor(outcomeContainer, msg);
  else appendEditOutcomes(outcomeContainer, msg, detailOutcomes);
  if (msg.confirmToken) syncReviewControls(msg);

  if (!overflow && Array.isArray(msg.missingKeywords) && msg.missingKeywords.length > 0) {
    const gaps = document.createElement('p');
    gaps.className = 'msg-gaps';
    gaps.textContent = t('sp.gapsNotOnMaster', { keywords: msg.missingKeywords.slice(0, 8).join(', ') });
    report.append(gaps);
  }

  if (!overflow && Array.isArray(msg.impactGaps) && msg.impactGaps.length > 0) {
    const impact = document.createElement('p');
    impact.className = 'msg-impact';
    const categories = isZh()
      ? msg.impactGaps.slice(0, 3).join('、')
      : msg.impactGaps.slice(0, 3).join(', ').replace(/, ([^,]*)$/, ' or $1');
    impact.textContent = t('sp.impactGapsHint', { categories });
    report.append(impact);
  }

  if (msg.intent === 'error' && (msg.reconnect || (msg.versionConflict && msg.retryAction))) {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-secondary btn-xs';
    retryBtn.textContent = msg.versionConflict && !msg.reconnect
      ? t('sp.retryOnLatest')
      : msg.retryAction ? t('sp.reconnectAndRetry') : t('common.reconnect');
    retryBtn.addEventListener('click', async () => {
      if (state.activeAbortController) return;
      const sessionToken = state.sessionToken;
      if (msg.reconnect) {
        const ok = await reconnectLocalClients({ silent: Boolean(msg.retryAction) });
        if (!ok || state.sessionToken !== sessionToken || !msg.retryAction) return;
      } else {
        await refreshActiveResume();
        if (state.sessionToken !== sessionToken || !msg.retryAction) return;
      }
      if (msg.retryAction.type === 'generate') {
        await handleOneClickGenerate();
      } else if (msg.retryAction.type === 'chat' && msg.retryAction.text) {
        await handleChatSubmit(new Event('submit'), msg.retryAction);
      }
    });

    actions.append(retryBtn);
    wrap.append(actions);
  }

  const messageVersion = msg.result?.retrievedVersion || msg.result?.activeVersion || 1;
  const { pdf: messagePdf, tex: messageTex } = draftViewAssets(msg.result, messageVersion);
  if (messagePdf || messageTex) {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-secondary btn-xs';
    previewBtn.textContent = t('sp.previewVersion', { version: messageVersion });
    previewBtn.addEventListener('click', async () => {
      const currentDraft = sameDraftIdentity(state.lastResult, msg.result);
      if (!currentDraft || compareDraftRevisions(msg.result, state.lastResult) > 0) {
        state.lastResult = msg.result;
        state.resumeId = msg.result.resumeId || '';
        if (!currentDraft) state.resumeServerUrl = normalizeServerUrl(state.settings.serverUrl);
      }
      state.viewingVersion = messageVersion;
      renderActiveDraftStrip();
      await openPreviewFromGesture();
    });

    actions.append(previewBtn);
    if (messagePdf) {
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-ghost btn-xs';
      saveBtn.textContent = t('common.savePdf');
      saveBtn.addEventListener('click', async () => {
        await saveCurrentPdf(msg.result, messageVersion);
      });
      actions.append(saveBtn);
    }
    if (report === wrap) wrap.append(actions);
    else wrap.insertBefore(actions, report);
  }

  return wrap;
}

function renderChatThread() {
  if (state.messages.length === 0) {
    renderEmptyWelcome();
    renderComposerPills();
    return;
  }

  state.clearedChatUndo = null;
  const frag = document.createDocumentFragment();
  for (const msg of state.messages) {
    frag.append(createMessageElement(msg));
  }
  els.chatMessages.replaceChildren(frag);
  renderComposerPills();
  scrollChatToBottom();
}

function appendStreamingPlaceholder(initialText) {
  if (state.messages.length === 0) {
    els.chatMessages.replaceChildren();
  }
  const el = document.createElement('article');
  el.className = 'msg msg-assistant';

  const box = document.createElement('div');
  box.className = 'msg-progress';

  const bar = document.createElement('progress');
  bar.max = 100;
  bar.value = 10;

  const text = document.createElement('p');
  text.className = 'msg-progress-text';
  text.textContent = initialText;

  box.append(bar, text);
  el.append(box);
  els.chatMessages.append(el);
  scrollChatToBottom();

  return {
    el,
    update(progress, msg) {
      if (typeof progress === 'number') bar.value = progress;
      if (msg) text.textContent = msg;
      scrollChatToBottom();
    },
    remove() {
      el.remove();
    },
  };
}

function runInProgress() {
  return state.activeRun && !['complete', 'failed', 'cancelled', 'interrupted'].includes(state.activeRun.state);
}

function setBusy(busy) {
  const editorNote = editorRestriction();
  const restriction = editorNote || (!canChatForCapture() ? 'Load or review a job description to continue.' : '');
  const generatingHere = Boolean((busy || runInProgress()) && (!state.activeRun || state.activeRun.sessionKey === state.sessionKey));
  els.btnGenerate.disabled = busy || Boolean(runInProgress()) || Boolean(editorNote) || !canGenerateForCapture();
  els.btnGenerate.textContent = generatingHere ? t('sp.generating') : (state.lastResult ? t('sp.regenerateFresh') : t('sp.generateResume'));
  els.btnSend.hidden = busy;
  els.btnSend.disabled = Boolean(runInProgress() || restriction);
  els.chatInput.readOnly = Boolean(restriction);
  els.btnPasteJob.hidden = busy || !['checking', 'parked'].includes(state.capture.status);
  els.btnAcceptJobCapture.disabled = busy || els.jdTextarea.value.trim().length < 30;
  els.btnStop.hidden = !busy;
  els.btnStop.disabled = state.activeRun?.state === 'cancelling';
  els.btnRestoreRevision.disabled = busy;
  els.btnSavePdf.disabled = state.mutatingCandidate || (busy && canSaveCandidatePdf(state.lastResult, state.viewingVersion));
  const candidate = state.lastResult?.candidate;
  els.btnApplyCandidate.disabled = Boolean(busy || state.mutatingCandidate || candidate?.conflict ||
    (candidate?.review?.kind === 'job-gaps' && (state.viewingVersion !== candidate.baseVersion || !canChatForCapture() ||
      state.displayedGapPreview?.candidateId !== candidate.id)));
  els.btnDiscardCandidate.disabled = Boolean(busy || state.mutatingCandidate);
  els.draftPageBadge.disabled = busy || state.viewingVersion !== activeDraftVersion(state.lastResult);
  els.btnClearChat.disabled = busy;
  for (const button of els.revisionBar.querySelectorAll('button')) button.disabled = busy;
  for (const button of els.chatMessages.querySelectorAll('.msg-edit-choices button')) button.disabled = busy || Boolean(restriction);
  for (const msg of state.messages) {
    if (msg.confirmToken) syncReviewControls(msg);
  }
  els.editorContextNote.textContent = restriction;
  els.editorContextNote.hidden = !restriction;
  jobGaps?.sync();
}

async function triggerSaveAsDialog(url, filename, {
  version, token = state.sessionToken, failureMessage = 'Could not save the PDF.',
} = {}) {
  try {
    const pdf = await fetchPdf(new URL(url).origin, url);
    const downloadId = await savePdfAs(pdf, filename);
    if (version) onPdfSaved(downloadId, () => {
      if (token !== state.sessionToken) return;
      addCommand(reviewActivityText('saveAs', { version }));
      renderChatThread();
      void persistActiveSession();
    });
  } catch (error) {
    showToast(`${failureMessage} ${error.message}`, 'error');
    return false;
  }
  return true;
}

async function savePdfToSelectedFolder(downloadUrl, filename, { interactive = false } = {}) {
  const folder = state.folder;
  if (!folder?.handle) return { saved: false, reason: 'no-folder' };

  if (interactive) {
    const perm = await requestFolderPermission(folder.handle);
    if (state.folder !== folder) return { saved: false, reason: 'folder-changed' };
    folder.permission = perm;
    renderFolderState();
    if (perm !== 'granted') return { saved: false, reason: 'denied' };
  } else if (folder.permission !== 'granted') {
    return { saved: false, reason: 'permission-needed' };
  }

  const pdf = await fetchPdf(new URL(downloadUrl).origin, downloadUrl);
  const buffer = await pdf.arrayBuffer();
  if (state.folder !== folder) return { saved: false, reason: 'folder-changed' };
  const file = await writePdfToFolder(folder.handle, filename, buffer);
  return { saved: true, ...file };
}

function autoExportDraft(serverUrl, draft, version) {
  const path = draft.resumeId ? resumeFilePath(draft.resumeId, 'pdf', version) : draftPdfPath(draft, version);
  return autoExportPdf(`${serverUrl}${path}`, draft.pdfFilename);
}

async function autoExportPdf(url, filename, { notifyFailure = true } = {}) {
  if (!state.folder?.handle && isFolderPickerSupported()) {
    const seq = state.folderSeq;
    const folder = await getSavedFolder();
    if (folder && state.folderSeq === seq && !state.folder?.handle) {
      state.folder = folder;
      renderFolderState();
    }
  }
  if (!state.folder?.handle) return null;
  try {
    const saved = await savePdfToSelectedFolder(url, filename);
    if (!saved.saved && notifyFailure) showToast(t('sp.draftSavedLocallySavePdf'), 'info');
    return saved;
  } catch {
    if (notifyFailure) showToast(t('sp.draftSavedLocallyRetryFolder'), 'info');
    return { saved: false };
  }
}

async function saveCurrentPdf(result = state.lastResult, version = state.viewingVersion) {
  const token = state.sessionToken;
  const url = getCurrentPreviewUrl(result, version);
  if (!url) return;

  if (state.folder?.handle) {
    try {
      const folderRes = await savePdfToSelectedFolder(url, result.pdfFilename, { interactive: true });
      if (state.sessionToken !== token) return;
      if (folderRes.saved) {
        addCommand(reviewActivityText('savePdf', { version }));
        renderChatThread();
        await persistActiveSession();
        showToast(t('sp.savedToFolderToast', { filename: folderRes.filename, folder: folderRes.folderName }), 'success');
        return;
      }
    } catch (err) {
      showToast(t('sp.folderSaveFailed', { error: err.message }), 'error');
    }
  }
  await triggerSaveAsDialog(url, result.pdfFilename, { version, token });
}

async function saveDraftPdf() {
  if (state.mutatingCandidate) return;
  if (canSaveCandidatePdf(state.lastResult, state.viewingVersion)) {
    await changeCandidate('apply', { download: true });
    return;
  }
  await saveCurrentPdf();
}

async function openPreviewFromGesture({ bumpNonce = false } = {}) {
  if (!chrome.runtime?.id) {
    showToast(t('sp.extensionReloaded'), 'error');
    return;
  }
  if (!state.lastResult) {
    showToast(t('sp.generateOrLoadFirst'), 'info');
    return;
  }
  const { pdf, tex } = draftViewAssets(state.lastResult, state.viewingVersion);
  if (!pdf && !tex) return;
  try {
    const res = await publishPreviewSession({
      result: state.lastResult,
      viewingVersion: state.viewingVersion,
      status: 'ready',
      bumpNonce,
      openWindow: true,
      focusWindow: true,
    });
    if (!res?.ok) {
      showToast(t('sp.couldNotOpenPreviewDetail', { error: res?.error || t('common.unknownError') }), 'error');
    }
  } catch (err) {
    const msg = String(err?.message || err);
    showToast(
      msg.includes('Extension context invalidated')
        ? t('sp.extensionReloaded')
        : t('sp.couldNotOpenPreviewDetail', { error: msg }),
      'error',
    );
  }
}

async function ensureServerAwake(baseUrl, progressHandle) {
  if (state.health || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) return;
  progressHandle.update(8, t('sp.wakingCompanion'));
  const wakeRes = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' });
  if (wakeRes?.ok) {
    await checkServerHealth({ allowAutoWake: false });
  }
}

const runStorageKey = () => `paintItBlackRun:${state.hostWindowId}`;

function renderRunStrip() {
  const run = state.activeRun;
  // Same-job live runs already show progress in chat and Stop in the composer.
  const showBanner = Boolean(run && (run.sessionKey !== state.sessionKey || !state.activeAbortController));
  els.runStrip.hidden = !showBanner;
  if (!showBanner) {
    els.runLabel.textContent = '';
    return;
  }
  const stateLabel = run.state === 'cancelling' ? t('sp.runStopping')
    : run.state === 'complete' ? t('common.ready')
      : run.state === 'failed' ? t('sp.runFailed')
        : run.state === 'cancelled' ? t('sp.runStopped')
          : t('sp.generating');
  els.runLabel.textContent = `${run.label} · ${stateLabel}`;
  els.runLabel.title = run.status ? `${run.label} — ${run.status}` : run.label;
  els.btnStopRun.hidden = !['running', 'cancelling', undefined].includes(run.state);
  els.btnStopRun.disabled = run.state === 'cancelling';
}

function setActiveRun(run) {
  state.activeRun = run;
  renderRunStrip();
  setBusy(Boolean(state.activeAbortController));
}

async function stopActiveRun() {
  const run = state.activeRun;
  if (!run || run.state === 'cancelling') return;
  try {
    const response = await companionFetch(run.serverUrl, `/api/runs/${run.id}/cancel`, { method: 'POST' });
    if (!response.ok) throw new Error(t('sp.couldNotStopRun'));
    if (!state.activeAbortController && state.activeRun === run) await resumeWindowRun();
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function switchToRun() {
  const run = state.activeRun;
  if (!run) return;
  if (state.sessionKey !== run.sessionKey && !state.activeAbortController) {
    const saved = await readJobSession(run.jobUrl) || await readWindowSession(state.hostWindowId);
    if (saved?.sessionKey !== run.sessionKey) {
      showToast(t('sp.openJobFromResumes'), 'info');
      return;
    }
    await replaceEditorSession(saved);
  }
  if (!state.activeAbortController) await resumeWindowRun();
  if (state.lastResult && state.sessionKey === run.sessionKey) await openPreviewFromGesture();
}

async function resumeWindowRun() {
  if (state.activeAbortController) return;
  const key = runStorageKey();
  const run = (await chrome.storage.session.get(key))[key];
  if (!run) return;
  setActiveRun(run);
  if (state.sessionKey === run.sessionKey) {
    await streamEndpoint({ endpoint: run.endpoint, initialStatus: t('sp.reconnectingRun'), resumeRun: run });
    return;
  }
  try {
    const response = await companionFetch(run.serverUrl, `/api/runs/${run.id}`);
    const status = response.ok && await response.json();
    if (state.activeRun !== run) return;
    if (status) {
      setActiveRun({ ...run, state: status.state, status: status.state });
      if (status.state === 'complete' && run.endpoint === '/api/tailor' && status.draft?.version === 1) {
        const first = await companionFetch(run.serverUrl, `/api/resumes/${encodeURIComponent(status.draft.resumeId)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1 }),
        });
        if (first.ok) await autoExportDraft(run.serverUrl, (await first.json()).draft, 1);
      }
    } else if (response.status === 404) {
      await chrome.storage.session.remove(key);
      setActiveRun(null);
    }
  } catch { /* The pinned run can be reconnected when the Companion returns. */ }
}

async function streamEndpoint({ endpoint, requestBody, initialStatus, notifyPopup = false, retryAction = null, resumeRun = null }) {
  const mySessionToken = state.sessionToken;
  const baseUrl = resumeRun?.serverUrl || normalizeServerUrl(state.settings.serverUrl);
  const run = resumeRun || {
    id: crypto.randomUUID(), endpoint, serverUrl: baseUrl, sessionKey: state.sessionKey, jobUrl: state.jobSessionUrl,
    label: [els.companyInput.value.trim(), els.jobTitleInput.value.trim()].filter(Boolean).join(' · ') || t('sp.currentJob'),
  };
  const payload = { ...requestBody, ...(state.resumeId && { resumeId: state.resumeId }), runId: run.id,
    ...(state.lastResult && { pageTarget: state.lastResult.pageTarget ?? 1 }),
  };
  const progressHandle = appendStreamingPlaceholder(initialStatus);
  const abortController = new AbortController();
  let reconnect = false;
  let finished = false;
  const handleTransportFailure = (error) => {
    abortController.signal.throwIfAborted();
    if (!(error instanceof TypeError)) throw error;
    reconnect = true;
    throw new Error(t('sp.connectionFailed'));
  };
  state.activeAbortController = abortController;
  setActiveRun({ ...run, state: 'running', status: initialStatus });
  setBusy(true);

  try {
    await chrome.storage.session.set({ [runStorageKey()]: run });
    await persistActiveSession();
    if (notifyPopup && state.lastResult) {
      await publishPreviewSession({
        status: 'regenerating',
        progress: 15,
        statusMessage: initialStatus,
      });
    }
    await ensureServerAwake(baseUrl, progressHandle);
    if (state.sessionToken !== mySessionToken) return;

    const response = await companionFetch(baseUrl, resumeRun ? `/api/runs/${run.id}/events` : endpoint, resumeRun ? {
      signal: abortController.signal,
    } : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: abortController.signal,
    }).catch(handleTransportFailure);

    if (state.sessionToken !== mySessionToken) return;

    if (!response.ok || !response.body) {
      if (!resumeRun || response.status === 404) finished = true;
      const data = await response.json().catch(() => null);
      throw Object.assign(new Error(data?.error || `HTTP ${response.status}`), {
        code: data?.code, pendingCandidate: data?.pendingCandidate,
      });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let donePayload = null;
    let chatPayload = null;
    let candidatePayload = null;
    let runStatus = null;
    let streamError = null;

    const handleBlock = async (block) => {
      if (state.sessionToken !== mySessionToken) return;
      let eventName = 'message';
      const dataLines = [];
      for (const rawLine of block.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length === 0) return;

      let data;
      try {
        data = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }

      if (eventName === 'stage') {
        progressHandle.update(data.progress, data.message);
        setActiveRun({ ...run, state: 'running', status: data.message || 'Working…' });
        if (notifyPopup && state.lastResult && data.step !== 'done') {
          await publishPreviewSession({
            status: 'regenerating',
            progress: typeof data.progress === 'number' ? data.progress : 45,
            statusMessage: data.message || 'Updating PDF…',
          });
        }
      } else if (eventName === 'agent' && data.kind === 'status' && data.text) {
        progressHandle.update(undefined, data.text);
      } else if (eventName === 'chat') {
        chatPayload = data;
      } else if (eventName === 'candidate') {
        candidatePayload = data.candidate;
      } else if (eventName === 'run') {
        runStatus = data;
      } else if (eventName === 'done') {
        donePayload = data;
      } else if (eventName === 'error') {
        streamError = data;
      }
    };

    while (true) {
      const { value, done } = await reader.read().catch(handleTransportFailure);
      if (state.sessionToken !== mySessionToken) return;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        await handleBlock(block);
      }
    }
    if (buffer.trim()) await handleBlock(buffer);
    if (state.sessionToken !== mySessionToken) return;

    finished = Boolean(streamError || donePayload || chatPayload || candidatePayload ||
      (runStatus && !['running', 'cancelling'].includes(runStatus.state)));
    if (!donePayload && runStatus?.draft?.resumeId) {
      donePayload = await readResumeDraft(baseUrl, runStatus.draft.resumeId, abortController.signal);
      if (state.sessionToken !== mySessionToken) return;
    }
    const candidate = candidatePayload || runStatus?.candidate;
    if (runStatus?.state === 'cancelled') {
      showToast(t('sp.stoppedToast'), 'info');
      if (notifyPopup) await publishPreviewSession({ status: 'ready' });
      return;
    }
    if (runStatus?.state === 'interrupted' && !candidate && !donePayload) {
      throw new Error(t('sp.companionRestarted'));
    }

    if (!streamError && runStatus?.state === 'failed') streamError = runStatus;
    if (streamError) {
      const err = new Error(streamError.message || 'Request failed');
      err.code = streamError.code;
      err.pendingCandidate = streamError.pendingCandidate || runStatus?.pendingCandidate;
      err.editOutcomes = streamError.editOutcomes;
      throw err;
    }

    progressHandle.remove();
    if (candidate) {
      if (candidatePayload && candidate.id && candidate.resumeId && state.lastResult?.resumeId === candidate.resumeId &&
          currentResumeServerUrl() === baseUrl && activeDraftVersion(state.lastResult) === candidate.baseVersion) {
        state.lastResult = { ...state.lastResult, candidate };
        renderActiveDraftStrip();
        await publishPreviewSession({ status: 'ready', result: state.lastResult, viewingVersion: activeDraftVersion(state.lastResult) });
        await persistActiveSession();
      } else if (!await restoreCandidate(baseUrl, { reference: candidate, signal: abortController.signal })) {
        throw new Error(t('sp.previewNoLongerAvailable'));
      }
      if (state.sessionToken !== mySessionToken) return;
      if (!chatPayload) return;
    }

    // Answers, confirmation previews, and clarification requests leave the current draft in place.
    if (chatPayload) {
      if (notifyPopup && state.lastResult) {
        await publishPreviewSession({ status: 'ready', progress: 100, statusMessage: '' });
      }
      state.messages.push({
        role: 'assistant',
        intent: ['clarify', 'confirm'].includes(chatPayload.intent) ? chatPayload.intent : 'qa',
        text: chatPayload.reply || '',
        editOutcomes: chatPayload.editOutcomes,
        ...(chatPayload.confirmToken ? { confirmToken: chatPayload.confirmToken } : {}),
        ...(chatPayload.overflowEditable ? { overflowEditable: true } : {}),
        ...(Array.isArray(chatPayload.overflowCandidates) ? { overflowCandidates: chatPayload.overflowCandidates } : {}),
        ...(Array.isArray(chatPayload.shortenTargets) ? { shortenTargets: chatPayload.shortenTargets } : {}),
      });
      renderChatThread();
      await persistActiveSession();
      return;
    }

    // Case 2: Generated or Edited PDF
    if (!donePayload) {
      throw new Error(t('sp.streamClosedNoResult'));
    }

    const intent = donePayload.intent || (endpoint === '/api/tailor' ? 'generate' : 'edit');
    await applyDraftResult(donePayload, baseUrl, { mySessionToken, intent });
  } catch (err) {
    progressHandle.remove();
    if (state.sessionToken !== mySessionToken) return;
    if (err.code === 'RESUME_REVIEW_EXISTS') {
      const restored = await restoreCandidate(baseUrl, {
        reference: err.pendingCandidate, signal: abortController.signal,
      }).catch(() => false);
      if (state.sessionToken !== mySessionToken) return;
      if (restored) {
        showToast(t('sp.openedPendingPreviewToast'), 'info');
        return;
      }
      err.message = t('sp.previewWaitingReview');
    }
    if (notifyPopup && state.lastResult) {
      await publishPreviewSession({ status: 'ready', progress: 100, statusMessage: '' });
    }
    if (err.name === 'AbortError') {
      showToast(t('sp.cancelledToast'), 'info');
    } else {
      const versionConflict = err.code === 'RESUME_VERSION_CONFLICT';
      const nextRetry = versionConflict && retryAction?.type === 'chat'
        ? { ...retryAction, baseVersion: undefined }
        : retryAction;
      state.messages.push({
        role: 'assistant',
        intent: 'error',
        text: err.message,
        errorCode: err.code,
        editOutcomes: err.editOutcomes,
        ...(reconnect ? { reconnect, retryAction: nextRetry } : {}),
        ...(versionConflict && nextRetry ? { versionConflict: true, retryAction: nextRetry } : {}),
      });
      renderChatThread();
      await persistActiveSession();
      if (err.code === 'JOB_IDENTITY_UNCLEAR') {
        setJobEditorOpen(true);
        (els.companyInput.value.trim() ? els.jobTitleInput : els.companyInput).focus();
      } else if (versionConflict) {
        state.activeAbortController = null;
        await refreshActiveResume();
      } else if (err.code === 'AUTH_REQUIRED') {
        await checkServerHealth({ allowAutoWake: false });
      }
    }
  } finally {
    progressHandle.remove();
    if (finished && state.activeRun?.id === run.id) {
      await chrome.storage.session.remove(runStorageKey()).catch(() => {});
      setActiveRun(null);
    }
    if (state.sessionToken === mySessionToken) {
      state.activeAbortController = null;
      setBusy(false);
      if (!state.browsingResumes && !await consumePendingSelection()) void checkActiveJobTab();
    }
  }
}

async function handleOneClickGenerate() {
  if (state.activeAbortController || runInProgress() || editorRestriction() ||
      !await validateActiveJobCapture({ generate: true }) || state.activeAbortController || runInProgress()) return;
  if (state.resumeId && !await checkMasterSource({ beforeRequest: true })) return;
  const pending = state.lastResult?.candidate;
  if (pending && !window.confirm(t('sp.confirmReplacePreviewDraft'))) return;
  const jd = els.jdTextarea.value.trim();

  state.messages.push({
    role: 'user',
    text: state.lastResult ? t('sp.regenerateFromMasterCmd', { version: activeDraftVersion(state.lastResult) }) : t('sp.generateTailoredResumeCmd'),
  });
  renderChatThread();

  await streamEndpoint({
    endpoint: state.lastResult ? '/api/regenerate' : '/api/tailor',
    initialStatus: t('sp.tailoringStatus', { agent: getActiveAgentDisplayName() }),
    notifyPopup: Boolean(draftViewAssets(state.lastResult, state.viewingVersion).pdf),
    retryAction: { type: 'generate' },
    requestBody: {
      sessionKey: state.sessionKey,
      ...(state.lastResult && { folderSlug: state.lastResult.folderSlug, mode: 'fresh',
        feedback: 'Regenerate for this posting.', baseVersion: activeDraftVersion(state.lastResult) }),
      ...(pending && { replacesCandidateId: pending.id }),
      companyName: els.companyInput.value.trim(),
      jobTitle: els.jobTitleInput.value.trim(),
      companyManual: state.companyManual,
      jobTitleManual: state.jobTitleManual,
      pageTitle: state.pageTitle,
      sourceUrl: state.sourceUrl,
      jobDescription: jd,
      userPrompt: '',
      masterResume: 'auto',
      ...backendRequestSettings(),
      fastMode: Boolean(state.settings.fastMode),
      systemPrompt: state.settings.systemPrompt || '',
    },
  });
}

async function handleChatSubmit(event, retry = null) {
  event.preventDefault();
  if (state.activeAbortController || runInProgress() || editorRestriction()) return;

  if (state.lastResult?.resumeId) {
    try {
      const saved = await chrome.storage.session.get(RESUME_REVISION_COMMITTED_KEY);
      const committed = saved[RESUME_REVISION_COMMITTED_KEY];
      if (committed && applyDraftRevision(committed)) void applyResumeRevisionCommitToSessions(committed).catch(() => {});
    } catch {
      // ignore session storage read failure
    }
  }

  const text = (retry?.text || els.chatInput.value).trim();
  if (!text || !await validateActiveJobCapture() || state.activeAbortController || runInProgress() || editorRestriction()) return;
  if (state.resumeId && !await checkMasterSource({ beforeRequest: true })) return;
  const pending = state.lastResult?.candidate;
  if (pending && !window.confirm(t('sp.confirmReplacePreviewRequest'))) return;
  const retryIndex = retry?.messageId
    ? state.messages.findIndex(({ role, id }) => role === 'user' && id === retry.messageId) : -1;
  const messageId = retryIndex >= 0 ? retry.messageId : crypto.randomUUID();
  const baseVersion = retry?.baseVersion ?? (state.lastResult ? Number(activeDraftVersion(state.lastResult)) : undefined);

  const priorHistory = (retryIndex >= 0 ? state.messages.slice(0, retryIndex) : state.messages)
    .filter((m) => !m.previousMaster && m.intent !== 'command' && m.intent !== 'error')
    .slice(-8)
    .map(({ role, text, id, editOutcomes }) => {
      const questions = Array.isArray(editOutcomes)
        ? editOutcomes.map((outcome) => outcome?.question || outcome?.message).join('\n') : '';
      return { role, text: text || questions, ...(role === 'user' && id ? { id } : {}) };
    });

  if (!retry) els.chatInput.value = '';
  if (retryIndex < 0) {
    state.messages.push({ id: messageId, role: 'user', text, ...(retry?.displayText && { displayText: retry.displayText }) });
  }
  renderChatThread();

  await streamEndpoint({
    endpoint: '/api/chat',
    initialStatus: t('sp.thinkingStatus', { agent: getActiveAgentDisplayName() }),
    notifyPopup: Boolean(draftViewAssets(state.lastResult, state.viewingVersion).pdf),
    retryAction: { type: 'chat', text, messageId, baseVersion },
    requestBody: {
      editProtocol: 1,
      sessionKey: state.sessionKey,
      messageId,
      message: text,
      history: priorHistory,
      folderSlug: state.lastResult?.folderSlug || '',
      ...(pending && { replacesCandidateId: pending.id }),
      ...(Number.isSafeInteger(baseVersion) && baseVersion > 0 ? { baseVersion } : {}),
      companyName: els.companyInput.value.trim(),
      jobTitle: els.jobTitleInput.value.trim(),
      companyManual: state.companyManual,
      jobTitleManual: state.jobTitleManual,
      pageTitle: state.pageTitle,
      sourceUrl: state.sourceUrl,
      jobDescription: els.jdTextarea.value.trim(),
      masterResume: 'auto',
      ...backendRequestSettings(),
      fastMode: Boolean(state.settings.fastMode),
      systemPrompt: state.settings.systemPrompt || '',
    },
  });
}

function backendRequestSettings() {
  const { agentId, effort, apiProvider, apiKey, apiBaseUrl } = state.settings;
  return {
    agentId: agentId || 'antigravity',
    model: getEffectiveModel(),
    effort: effort || '',
    apiProvider: apiProvider || 'openai',
    apiKey: agentId === 'api' ? apiKey || '' : '',
    apiBaseUrl: agentId === 'api' ? apiBaseUrl || '' : '',
    ...(inferencePolicyFor(state.settings) && { inferencePolicy: 'local-only' }),
  };
}

function setEditorVisible(visible) {
  state.browsingResumes = !visible;
  els.editorJobStrip.hidden = !visible;
  els.editorChat.hidden = !visible;
  if (!visible) {
    state.navCheckSeq += 1;
    clearTimeout(state.navDebounceTimer);
    clearTimeout(state.navRetryTimer);
  } else if (!state.activeAbortController) {
    if (canChatForCapture()) void checkMasterSource();
    void checkActiveJobTab();
  }
}

async function resetDraftKeepingJob() {
  const job = {
    company: els.companyInput.value,
    jobTitle: els.jobTitleInput.value,
    jobDescription: els.jdTextarea.value,
    sourceUrl: state.sourceUrl,
    sessionUrl: state.sessionUrl,
    jobSessionUrl: state.jobSessionUrl,
    pageTitle: state.pageTitle,
    companyManual: state.companyManual,
    jobTitleManual: state.jobTitleManual,
    jobDescriptionManual: state.jobDescriptionManual,
    manualJobTabId: state.manualJobTabId,
    manualJobTabUrl: state.manualJobTabUrl,
    capturedSourceKey: state.capturedSourceKey,
    confirmedCaptureDigest: state.confirmedCaptureDigest,
  };
  await replaceEditorSession(job, { keepOutgoing: false });
}

function renderMasterSource({ active, previous }) {
  const master = previous || active;
  els.masterSource.hidden = !master;
  if (!master) return;
  els.masterSource.classList.toggle('is-earlier', Boolean(previous));
  els.masterLabel.textContent = `${previous ? t('sp.earlierMaster') : t('sp.master')} · ${masterLabel(master)}`;
  els.btnSwitchMaster.hidden = !previous;
}

// Opening an archive temporarily replaces the live posting with its saved
// description. Keep the capture only if the tab, URL and job still match.
function matchingJobCapture(tabId, url, draft) {
  const capture = state.capture;
  if (capture.status !== 'ready' || capture.tabId !== tabId || !url ||
      capture.url !== url || normalizeJobUrl(draft.sourceUrl) !== url) return null;
  const jobDescription = els.jdTextarea.value;
  if (!sameJobPosting(draft, { companyName: els.companyInput.value, jobTitle: els.jobTitleInput.value, jobDescription })) return null;
  return {
    capture, jobDescription, jobDescriptionManual: state.jobDescriptionManual,
    companyManual: state.companyManual, jobTitleManual: state.jobTitleManual, pageTitle: state.pageTitle,
    capturedSourceKey: state.capturedSourceKey, confirmedCaptureDigest: state.confirmedCaptureDigest,
  };
}

async function switchJobMaster(active) {
  // Keep the posting and transcript. Earlier edit tokens, preview actions and
  // provider history belong to the old draft and cannot edit this one.
  const job = state.capture;
  state.sessionToken++;
  state.sessionKey = crypto.randomUUID();
  state.previewOwnerId = crypto.randomUUID();
  state.resumeId = active.id;
  state.resumeServerUrl = normalizeServerUrl(state.settings.serverUrl);
  state.keptForMaster = '';
  state.lastResult = null;
  state.viewingVersion = null;
  state.clearedChatUndo = null;
  state.messages = state.messages.map(({ role, id, text, displayText, intent }) => ({
    role, id, text, displayText, intent: intent === 'command' ? intent : undefined, previousMaster: true,
  }));
  if (job.status === 'archive') {
    state.archiveTabId = null;
    state.archiveTabUrl = '';
    if (job.livePosting) {
      const { jobDescription, ...fields } = job.livePosting;
      Object.assign(state, fields, { jobSessionUrl: job.url, sourceUrl: job.url });
      els.jdTextarea.value = jobDescription;
    } else {
      state.manualJobTabId = job.tabId;
      state.manualJobTabUrl = job.url;
      state.jobDescriptionManual = true;
      state.capture = { ...job, status: 'manual', source: t('sp.captureSourceFromResumes') };
    }
  }
  addCommand(t('sp.useUpdatedMasterCmd', { label: masterLabel(active) }));
  renderMasterSource({ active });
  updateJobDisplay();
  renderActiveDraftStrip();
  renderChatThread();
  const token = state.sessionToken;
  await persistActiveSession();
  if (token !== state.sessionToken) return;
  await publishPreviewSession({ status: 'idle', sameWindowOnly: true, bumpNonce: true });
  if (token === state.sessionToken) els.btnGenerate.focus();
}

async function checkMasterSource({ force = false, beforeRequest = false } = {}) {
  if (state.masterPrompt || state.activeAbortController || state.mutatingCandidate || runInProgress()) return false;
  const { sessionToken, resumeId, capture } = state;
  const serverUrl = normalizeServerUrl(state.settings.serverUrl);
  const current = () => sessionToken === state.sessionToken && resumeId === state.resumeId &&
    capture === state.capture && normalizeServerUrl(state.settings.serverUrl) === serverUrl &&
    !state.browsingResumes && !state.activeAbortController && !state.mutatingCandidate && !runInProgress();
  try {
    const context = await readMasterContext(serverUrl, resumeId);
    if (!current() || state.masterPrompt) return false;
    const { active, previous } = context;
    if (!active) {
      els.masterSource.hidden = true;
      return true;
    }
    if (resumeId && !context.selected) {
      els.masterSource.hidden = true;
      // Setup can remove an unused import selected in another window.
      if (state.lastResult) throw new Error(t('sp.resumeNoLongerAvailable'));
      await switchJobMaster(active);
      return false;
    }
    // No bound draft means Generate will already use the active master.
    if (!resumeId) {
      renderMasterSource({ active });
      return true;
    }
    // Older Companions don't identify which import a draft belongs to.
    if (context.selected.kind === 'draft' && !previous && context.selected.masterId !== active.id) {
      els.masterSource.hidden = false;
      els.masterSource.classList.toggle('is-earlier', true);
      els.masterLabel.textContent = t('sp.masterUnverified');
      els.btnSwitchMaster.hidden = true;
      return true;
    }
    renderMasterSource(context);
    if (!previous || (!force && state.keptForMaster === active.id)) return true;
    if (document.querySelector('dialog[open]')) return false;
    const controller = new AbortController();
    state.masterPrompt = controller;
    try {
      const choice = await showMasterChange(serverUrl, context, {
        job: els.companyInput.value.trim() || t('sp.thisJobFallback'), signal: controller.signal,
      });
      if (!current() || controller.signal.aborted) return false;
      if (choice === 'keep') {
        state.keptForMaster = active.id;
        addCommand(t('sp.keepDraftEarlierMasterCmd'));
        renderChatThread();
        await persistActiveSession();
      } else if (choice === 'switch' || choice === 'deleted') {
        const latest = await readMasterContext(serverUrl);
        if (!current() || controller.signal.aborted) return false;
        if (latest.active?.id !== active.id) throw new Error(t('sp.masterChangedAgain'));
        await switchJobMaster(active);
      }
      // Never replay a Generate click or an old edit after the user chooses a master.
      return false;
    } finally {
      if (state.masterPrompt === controller) state.masterPrompt = null;
    }
  } catch (error) {
    if (current() && (force || beforeRequest)) showToast(error.message || t('sp.couldNotVerifyMaster'), 'error');
    return false;
  }
}

async function replaceEditorSession(session, { keepOutgoing = true, openPreview = false, focusPreview = false } = {}) {
  if (keepOutgoing) void persistActiveSession();
  resetSession();
  restoreSavedSessionIntoState(session);
  const token = state.sessionToken;
  await persistActiveSession();
  if (state.sessionToken === token) {
    await publishPreviewSession({
      status: state.lastResult ? 'ready' : 'idle',
      progress: state.lastResult ? 100 : 0,
      sameWindowOnly: !openPreview,
      openWindow: openPreview && Boolean(state.lastResult),
      focusWindow: focusPreview,
      bumpNonce: true,
    }).catch(() => {});
    if (!state.initializing) void refreshActiveResume();
  }
}

async function activateResume(result) {
  if (!result?.resumeId || !['master', 'draft'].includes(result.kind) || (result.kind === 'draft' && !result.draft)) {
    throw new Error(t('sp.couldNotOpenSelectedResume'));
  }
  const activeTab = await getActiveTab().catch(() => null);
  const previousCapture = state.capture;
  const previousNav = state.navCheckSeq;
  const archiveTabUrl = normalizeJobUrl(activeTab?.url);
  if (result.kind === 'draft') {
    const version = result.viewingVersion || result.draft.viewingVersion || activeDraftVersion(result.draft);
    const details = { ...result.draft, resumeId: result.resumeId, retrievedVersion: version };
    const livePosting = matchingJobCapture(activeTab?.id, archiveTabUrl, details);
    const { pdf, tex } = draftViewAssets(details, version);
    await replaceEditorSession({
      resumeId: result.resumeId,
      resumeServerUrl: normalizeServerUrl(state.settings.serverUrl),
      archiveTabUrl,
      archiveTabId: activeTab?.id,
      jobSessionUrl: '',
      sessionUrl: normalizeJobUrl(details.sourceUrl || '') || `resume:${result.resumeId}`,
      lastResult: details,
      viewingVersion: version,
      messages: [{
        role: 'assistant', intent: 'qa', result: details,
        text: t('sp.loadedVersionPdf', { filename: details.pdfFilename, version }),
        missingKeywords: details.missingKeywords || [],
        impactGaps: details.impactGaps || [],
      }],
    }, { openPreview: Boolean(pdf || tex), focusPreview: Boolean(pdf || tex) });
    if (previousNav === state.navCheckSeq) setJobCapture({ status: 'archive', tabId: activeTab?.id, url: archiveTabUrl, livePosting });
  } else {
    await replaceEditorSession({
      company: els.companyInput.value,
      jobTitle: els.jobTitleInput.value,
      jobDescription: els.jdTextarea.value,
      sourceUrl: state.sourceUrl,
      sessionUrl: state.sessionUrl,
      jobSessionUrl: '',
      pageTitle: state.pageTitle,
      companyManual: state.companyManual,
      jobTitleManual: state.jobTitleManual,
      jobDescriptionManual: state.jobDescriptionManual,
      manualJobTabId: state.manualJobTabId,
      manualJobTabUrl: state.manualJobTabUrl,
      capturedSourceKey: state.capturedSourceKey,
      confirmedCaptureDigest: state.confirmedCaptureDigest,
      resumeId: result.resumeId,
      archiveTabUrl,
    });
    if (previousNav === state.navCheckSeq) setJobCapture(previousCapture);
    showToast(t('sp.loadedResumeToast', { name: result.name || result.masterFilename || t('sp.masterResumeFallback') }), 'success');
  }
  if (state.health && !state.health.masters?.length) applyHealthResponse(state.health);
  await persistActiveSession();
}

async function handleDeletedResume(item) {
  await clearDeletedResumeFromSessions(item.id).catch(() => {});
  if (state.resumeId === item.id) {
    await resetDraftKeepingJob();
  }
}

function captureSourceLabel(source) {
  switch (source) {
    case 'ashby': return 'Ashby';
    case 'greenhouse': return 'Greenhouse';
    case 'lever': return 'Lever';
    case 'linkedin': return 'LinkedIn';
    case 'workday': return 'Workday';
    case 'indeed': return 'Indeed';
    case 'json-ld': return t('sp.captureSourceStructured');
    case 'job-details': return t('sp.captureSourceJobDetails');
    case 'selection': return t('sp.captureSourceSelection');
    default: return '';
  }
}
function jobPageOrigin(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

async function canReadJobTab(tab) {
  const origin = jobPageOrigin(tab.url);
  if (!origin) return false;
  if (state.gestureCaptureOrigins.get(tab.id) === origin) return true;
  const pattern = jobBoardPattern(tab.url);
  if (pattern) return chrome.permissions.contains({ origins: [pattern] });
  return customCareersSiteAllowed(customCareersSite(tab.url));
}

function closeJobAccess() {
  state.jobAccess = null;
  if (els.jobAccessDialog.open) els.jobAccessDialog.close();
}

function showJobAccess(tab, site) {
  if (state.browsingResumes || state.activeAbortController || document.querySelector('dialog[open]')) return;
  // Keep the exact URL in memory only. Display the host without referral parameters.
  state.jobAccess = { tabId: tab.id, url: tab.url, site, seq: state.navCheckSeq };
  state.promptedJobTabs.set(tab.id, tab.url);
  els.jobAccessHost.textContent = site.host;
  els.jobAccessStatus.textContent = '';
  els.btnAllowJobSite.disabled = els.btnLoadJobOnce.disabled = els.btnPasteJobManually.disabled = false;
  els.jobAccessDialog.showModal();
}

function matchesAccessTab(request, tab) {
  return request && request === state.jobAccess && request.seq === state.navCheckSeq &&
    activeTabMatches(tab, request.tabId) && tab.url === request.url && (!tab.pendingUrl || tab.pendingUrl === tab.url);
}

async function chooseJobAccess(choice) {
  const request = state.jobAccess;
  if (!request || request.seq !== state.navCheckSeq || request.busy || state.activeAbortController) return;
  request.busy = true;
  els.btnAllowJobSite.disabled = els.btnLoadJobOnce.disabled = els.btnPasteJobManually.disabled = true;
  try {
    // Chrome's permission request must run directly in the Allow button gesture.
    if (choice === 'allow' && !await allowCustomCareersSite(request.site)) {
      if (request === state.jobAccess) els.jobAccessStatus.textContent = t('sp.jobAccessStillOff');
      return;
    }
    const tab = await getActiveTab();
    if (!matchesAccessTab(request, tab)) {
      if (request === state.jobAccess) closeJobAccess();
      return;
    }
    if (choice === 'paste') {
      closeJobAccess();
      await beginManualJob(tab);
      return;
    }
    let once;
    if (choice === 'once') {
      // A panel click doesn't confer activeTab. Use access Chrome already grants
      // for this document, or direct the user to the toolbar for temporary access.
      once = await capturePageIdentity(tab.id).catch(() => null);
      if (request !== state.jobAccess) return;
      if (!once?.documentId || once.url !== normalizeJobUrl(request.url)) {
        request.awaitingToolbar = true;
        els.jobAccessStatus.textContent = t('sp.jobAccessToolbarHint');
        return;
      }
    }
    if (!matchesAccessTab(request, await getActiveTab())) return;
    scheduleAutoPageCheck(tab.id, { explicit: true, delayMs: 0, allowRetry: true, once });
  } catch {
    if (request === state.jobAccess) els.jobAccessStatus.textContent = t('sp.jobAccessLoadError');
  } finally {
    if (request === state.jobAccess) {
      request.busy = false;
      els.btnAllowJobSite.disabled = els.btnLoadJobOnce.disabled = els.btnPasteJobManually.disabled = false;
    }
  }
}

function activeTabMatches(tab, tabId) {
  return tab?.id === tabId && tab.active === true &&
    (state.hostWindowId === null || tab.windowId === state.hostWindowId);
}

async function capturePageIdentity(tabId, documentId) {
  const [injection] = await chrome.scripting.executeScript({
    target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
    func: () => location.href,
  });
  return injection && { url: normalizeJobUrl(injection.result), documentId: injection.documentId };
}

async function consumePendingSelection() {
  if (state.activeAbortController || els.experiencesDialog.open || state.browsingResumes) return false;
  const seq = state.navCheckSeq;
  try {
    const key = pendingSelectionKey(state.hostWindowId);
    const pending = (await chrome.storage.session.get(key))[key];
    if (pending?.tabId == null) return false;
    await chrome.storage.session.remove(key);
    const pageUrl = normalizeJobUrl(pending.url);
    const active = await getActiveTab();
    if (!pageUrl || seq !== state.navCheckSeq || !activeTabMatches(active, pending.tabId) ||
        normalizeJobUrl(active.url) !== pageUrl || pending.capturedAt <= (state.tabNavigationTimes.get(active.id) || 0) ||
        state.activeAbortController) return false;
    const identity = await capturePageIdentity(active.id);
    if (seq !== state.navCheckSeq || !identity || identity.url !== pageUrl || state.activeAbortController) return false;
    const once = state.jobAccess?.awaitingToolbar && matchesAccessTab(state.jobAccess, active);
    closeJobAccess();
    if (!once) state.gestureCaptureOrigins.set(active.id, jobPageOrigin(identity.url));
    if (!pending.text) {
      scheduleAutoPageCheck(active.id, { explicit: true, allowRetry: true, once: once ? identity : null });
      return true;
    }
    const extracted = {
      ...identity,
      pageTitle: pending.pageTitle,
      jobDescription: pending.text,
      extractorSource: 'selection',
      isJobPage: true,
    };
    const isCurrent = () => seq === state.navCheckSeq && !state.activeAbortController;
    if (!await showJobSession(extracted, active, { isCurrent })) return false;
    showToast(t('sp.loadedHighlightToast'), 'success');
    return true;
  } catch {
    return false;
  }
}

async function extractTabFields(tabId, documentId) {
  const [injection] = await chrome.scripting.executeScript({
    target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
    files: ['content/extract-jd.js'],
  });
  return injection?.result ? { ...injection.result, documentId: injection.documentId } : null;
}

async function getActiveTab() {
  const where = state.hostWindowId === null ? { currentWindow: true } : { windowId: state.hostWindowId };
  const [tab] = await chrome.tabs.query({ active: true, ...where });
  return tab;
}

function previousPosting(key) {
  if (!key) return null;
  try {
    const [companyName, jobTitle] = JSON.parse(key);
    return { companyName, jobTitle };
  } catch {
    return null;
  }
}

function postingIdentity(extracted, tab) {
  return resolveJobIdentity({
    companyName: extracted.company,
    jobTitle: extracted.jobTitle,
    jobDescription: extracted.jobDescription,
    pageTitle: extracted.pageTitle || tab.title,
  });
}

async function captureDigest({ companyName, jobTitle }, jobDescription) {
  const source = JSON.stringify([companyName, jobTitle, jobDescription]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function showJobSession(extracted, tab, { isCurrent }) {
  const jobUrl = normalizeJobUrl(extracted.url || tab.url);
  const posting = postingIdentity(extracted, tab);
  const { companyName, jobTitle } = posting;
  const sourceKey = companyName || jobTitle ? JSON.stringify([companyName, jobTitle]) : '';
  const [stored, digest] = await Promise.all([
    readJobSession(jobUrl).catch(() => null),
    captureDigest(posting, extracted.jobDescription),
  ]);
  if (!isCurrent()) return false;
  const current = { ...posting, jobDescription: extracted.jobDescription };
  const matches = (session, jobDescription) => session?.confirmedCaptureDigest === digest ||
    sameJobPosting(current, { ...previousPosting(session?.capturedSourceKey), jobDescription });
  const sameSession = jobUrl === state.jobSessionUrl && state.archiveTabId == null && matches(state, els.jdTextarea.value);
  const sameStoredPosting = stored && matches(stored, stored.jobDescription);
  const selected = extracted.extractorSource === 'selection';
  const confirmedDigest = sameSession ? state.confirmedCaptureDigest : sameStoredPosting && stored?.confirmedCaptureDigest;
  const uncertain = !selected && confirmedDigest !== digest && (
    !extracted.isJobPage || !companyName || !jobTitle || !captureSourceLabel(extracted.extractorSource)
  );
  const pageFields = {
    sourceUrl: safeHttpUrl(jobUrl),
    pageTitle: extracted.pageTitle || tab.title || '',
    capturedSourceKey: sourceKey || (sameSession ? state.capturedSourceKey : sameStoredPosting && stored?.capturedSourceKey) || '',
  };
  if (sameSession) {
    Object.assign(state, pageFields);
    if (!state.companyManual && !state.lastResult) els.companyInput.value = companyName;
    if (!state.jobTitleManual && !state.lastResult) els.jobTitleInput.value = jobTitle;
    if (selected || (!state.jobDescriptionManual && extracted.jobDescription)) els.jdTextarea.value = extracted.jobDescription;
    if (selected) state.jobDescriptionManual = true;
  } else {
    const resume = sameStoredPosting ? stored : null;
    await replaceEditorSession({
      ...resume,
      ...pageFields,
      company: resume?.companyManual || resume?.lastResult ? resume.company : companyName,
      jobTitle: resume?.jobTitleManual || resume?.lastResult ? resume.jobTitle : jobTitle,
      jobDescription: !selected && resume?.jobDescriptionManual ? resume.jobDescription : extracted.jobDescription,
      jobDescriptionManual: selected || Boolean(resume?.jobDescriptionManual),
      sessionUrl: jobUrl,
      jobSessionUrl: jobUrl,
    }, { keepOutgoing: !state.initializing });
  }
  if (!isCurrent()) return false;
  setJobCapture({
    status: uncertain ? 'review' : 'ready',
    tabId: tab.id,
    documentId: extracted.documentId,
    url: jobUrl,
    digest,
    selected,
    source: captureSourceLabel(extracted.extractorSource) || displayUrlHost(jobUrl),
    hint: uncertain ? t('sp.reviewCapturedHint') : '',
  });
  await persistActiveSession();
  if (state.lastResult) {
    void refreshActiveResume();
  } else if (isCurrent() && !state.resumeId && !runInProgress() && !uncertain && !selected &&
      !state.companyManual && !state.jobTitleManual && !state.jobDescriptionManual) {
    // A panel reload can lose the run and job session while its preview remains on disk.
    void restoreCandidate(currentResumeServerUrl(), { isCurrent }).catch(() => {});
  }
  return true;
}

function parkJobCapture(tabId, hint = t('sp.parkDefaultHint')) {
  setJobCapture({ status: 'parked', tabId, hint });
}

async function beginManualJob(verifiedTab) {
  if (state.activeAbortController || state.browsingResumes) return;
  const seq = ++state.navCheckSeq;
  const tab = verifiedTab ?? await getActiveTab().catch(() => null);
  if (seq !== state.navCheckSeq || !tab?.id) return;
  const url = normalizeJobUrl(tab.url);
  if (state.manualJobTabId !== tab.id || state.manualJobTabUrl !== url) {
    await replaceEditorSession({ manualJobTabId: tab.id, manualJobTabUrl: url, jobDescriptionManual: true });
  }
  if (seq !== state.navCheckSeq) return;
  setJobCapture({ status: 'manual', tabId: tab.id, url });
  setJobEditorOpen(true);
  els.jdTextarea.focus();
}

async function checkTabForNewJobPage(tabId, seq, { explicit = false, allowRetry = false, once } = {}) {
  const isCurrent = () => seq === state.navCheckSeq && !state.browsingResumes && !els.experiencesDialog.open &&
    !state.initializing && !state.activeAbortController;
  if (!isCurrent()) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isCurrent() || !activeTabMatches(tab, tabId)) return;
    const url = normalizeJobUrl(tab.url);
    if (!explicit && state.manualJobTabId === tabId && state.manualJobTabUrl === url) {
      setJobCapture({ status: 'manual', tabId, url, source: state.sourceUrl ? t('sp.captureSourceFromResumes') : '' });
      if (!els.jdTextarea.value.trim()) setJobEditorOpen(true);
      return;
    }
    if (!explicit && state.archiveTabId === tabId && state.archiveTabUrl === url && state.resumeId) {
      setJobCapture({ status: 'archive', tabId, url });
      return;
    }
    if (!isTrackableWebUrl(tab.url)) {
      parkJobCapture(tabId, t('sp.parkCannotRead'));
      return;
    }
    if (tab.pendingUrl && tab.pendingUrl !== tab.url) return;
    if (once && once.url !== url) return;
    const canRead = once?.documentId || await canReadJobTab(tab);
    if (!isCurrent()) return;
    if (!canRead) {
      const site = customCareersSite(tab.url);
      if (site && (explicit || looksLikeJobUrl(tab.url))) {
        parkJobCapture(tabId, t('sp.parkAutoOffForSite', { host: site.host }));
        if (explicit || state.promptedJobTabs.get(tabId) !== tab.url) showJobAccess(tab, site);
      } else {
        parkJobCapture(tabId);
      }
      return;
    }
    const extracted = await extractTabFields(tabId, once?.documentId);
    const active = await getActiveTab();
    if (!isCurrent() || !activeTabMatches(active, tabId)) return;
    const jobUrl = normalizeJobUrl(extracted?.url);
    if (!extracted || normalizeJobUrl(active.url) !== jobUrl ||
        (once && (jobUrl !== once.url || extracted.documentId !== once.documentId))) {
      parkJobCapture(tabId);
      return;
    }
    if (extracted.pendingSpaLoad && allowRetry) {
      state.navRetryTimer = setTimeout(() => checkTabForNewJobPage(tabId, seq, { explicit, once }), 750);
      return;
    }
    const useful = extracted.jobDescription?.trim().length >= 30;
    if (!useful || (!extracted.isJobPage && !explicit && extracted.extractorSource !== 'selection')) {
      parkJobCapture(tabId, t('sp.parkNoPostingFound'));
      return;
    }
    await showJobSession(extracted, tab, { isCurrent });
  } catch {
    if (isCurrent()) parkJobCapture(tabId);
  }
}

function scheduleAutoPageCheck(tabId, { delayMs = 200, explicit = false, allowRetry = false, once } = {}) {
  closeJobAccess();
  clearTimeout(state.navDebounceTimer);
  clearTimeout(state.navRetryTimer);
  const seq = ++state.navCheckSeq;
  if (Number.isInteger(tabId)) {
    if (state.capture.status !== 'checking' || state.capture.tabId !== tabId) {
      setJobCapture({ status: 'checking', tabId });
    }
    state.navDebounceTimer = setTimeout(() => {
      void checkTabForNewJobPage(tabId, seq, { explicit, allowRetry, once });
    }, delayMs);
  } else {
    parkJobCapture(null);
  }
}

async function checkActiveJobTab({ explicit = false } = {}) {
  const seq = state.navCheckSeq;
  const tab = await getActiveTab().catch(() => null);
  // Refresh must offer automatic access even after a successful toolbar read.
  const site = explicit && customCareersSite(tab?.url);
  if (site && !await customCareersSiteAllowed(site).catch(() => false)) {
    if (seq === state.navCheckSeq && activeTabMatches(tab, tab.id) && (!tab.pendingUrl || tab.pendingUrl === tab.url)) {
      showJobAccess(tab, site);
    }
    return;
  }
  if (seq === state.navCheckSeq) {
    if (!explicit && state.capture.tabId === tab?.id && ['archive', 'manual', 'ready'].includes(state.capture.status)) return;
    scheduleAutoPageCheck(tab?.id, { delayMs: explicit ? 0 : 200, explicit, allowRetry: true });
  }
}

async function validateActiveJobCapture({ generate = false } = {}) {
  const capture = state.capture;
  if (generate ? !canGenerateForCapture() : !canChatForCapture()) return false;
  try {
    const active = await getActiveTab();
    if (state.capture !== capture) return false;
    if (!activeTabMatches(active, capture.tabId) || normalizeJobUrl(active.url) !== capture.url) {
      scheduleAutoPageCheck(active?.id, { allowRetry: true });
      return false;
    }
    if (capture.status === 'manual' || capture.status === 'archive') return true;
    const current = capture.selected
      ? await capturePageIdentity(active.id, capture.documentId)
      : await extractTabFields(active.id);
    if (state.capture !== capture || !current || current.documentId !== capture.documentId ||
        normalizeJobUrl(current.url) !== capture.url || (!capture.selected &&
          await captureDigest(postingIdentity(current, active), current.jobDescription) !== capture.digest)) {
      if (state.capture === capture) scheduleAutoPageCheck(active.id, { allowRetry: true });
      return false;
    }
    return state.capture === capture;
  } catch {
    if (state.capture === capture) parkJobCapture(capture.tabId);
    return false;
  }
}

function installClosedByFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

async function handlePickFolder() {
  try {
    const folder = await pickOutputFolder();
    state.folderSeq += 1;
    state.folder = folder;
    renderFolderState();
    showToast(t('sp.saveFolderSetToast', { name: state.folder.name }), 'success');
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast(t('sp.pickFolderFailedToast', { error: err.message }), 'error');
    }
  }
}

function experienceResumeScope() {
  const draft = state.lastResult;
  const version = activeDraftVersion(draft);
  let sectionUnavailableReason = '';
  if (!draft?.resumeId || draft.resumeId !== state.resumeId || draft.readOnly) {
    sectionUnavailableReason = t('sp.sectionNeedEditableDraft');
  } else if (state.viewingVersion !== version) {
    sectionUnavailableReason = t('sp.sectionNeedLatestVersion', { version });
  } else if (!draftViewAssets(draft, version).tex) {
    sectionUnavailableReason = t('sp.sectionNeedTexSource');
  }
  return {
    resumeId: state.resumeId,
    master: draft?.masterUsed,
    draftLabel: [draft?.companyName, draft?.jobTitle].filter(Boolean).join(' · '),
    draftVersion: sectionUnavailableReason ? undefined : version,
    sectionUnavailableReason,
    serverUrl: currentResumeServerUrl(),
    sessionToken: state.sessionToken,
  };
}

function isCurrentExperienceScope(scope) {
  return scope.sessionToken === state.sessionToken && scope.resumeId === state.resumeId &&
    scope.serverUrl === currentResumeServerUrl();
}

async function refreshExperienceScope(scope) {
  if (!isCurrentExperienceScope(scope)) return null;
  await refreshActiveResume();
  return isCurrentExperienceScope(scope) ? experienceResumeScope() : null;
}

async function showSectionCandidate(candidate, scope) {
  if (!els.experiencesDialog.open || !isCurrentExperienceScope(scope) || candidate.resumeId !== scope.resumeId ||
      candidate.baseVersion !== scope.draftVersion || experienceResumeScope().draftVersion !== scope.draftVersion) return false;
  els.experiencesDialog.close('section-review');
  await showEditorCandidate(candidate);
  return true;
}

async function showEditorCandidate(candidate) {
  state.lastResult = { ...state.lastResult, candidate };
  renderActiveDraftStrip();
  await Promise.all([openPreviewFromGesture({ bumpNonce: true }), persistActiveSession()]);
}

function wireEvents() {
  els.btnSwitchMaster.addEventListener('click', () => { void checkMasterSource({ force: true }); });
  els.draftPageBadge.addEventListener('change', changePageTarget);
  els.btnSwitchRun.addEventListener('click', () => { void switchToRun(); });
  els.btnStopRun.addEventListener('click', () => { void stopActiveRun(); });
  els.btnPreviewCandidate.addEventListener('click', () => { void openPreviewFromGesture({ bumpNonce: true }); });
  els.btnApplyCandidate.addEventListener('click', () => { void changeCandidate('apply'); });
  els.btnDiscardCandidate.addEventListener('click', () => { void changeCandidate('discard'); });
  installClosedByFallback();
  jobGaps = wireJobGaps({
    getScope() {
      const scope = experienceResumeScope();
      const jobDescription = els.jdTextarea.value.trim();
      if (!scope.draftVersion || !jobDescription || !canChatForCapture() || state.lastResult.candidate ||
          state.mutatingCandidate || state.activeAbortController || runInProgress()) return null;
      return { ...scope, jobDescription, pageTarget: state.lastResult.pageTarget ?? 1 };
    },
    validateCapture: validateActiveJobCapture,
    onStaged: showEditorCandidate,
    refresh: refreshActiveResume,
  });
  wireExperienceLibrary({
    getServerUrl: currentResumeServerUrl,
    getResumeScope: experienceResumeScope,
    getAgentSettings: () => backendRequestSettings(),
    composer: els.chatInput,
    onSectionConflict: refreshExperienceScope,
    onCandidateStaged: showSectionCandidate,
    onClose: async () => {
      if (!state.browsingResumes && !await consumePendingSelection()) void checkActiveJobTab();
    },
  });
  wireResumeLibrary({
    getServerUrl: () => normalizeServerUrl(state.settings.serverUrl),
    activate: activateResume,
    openReadOnlyPreview: openLibraryPreview,
    setEditorVisible,
    onDeleted: handleDeletedResume,
  });

  els.btnStatusDot.addEventListener('click', async () => {
    await reconnectLocalClients();
  });
  els.btnRetryHealth.addEventListener('click', async () => {
    await reconnectLocalClients();
  });

  els.btnOpenJobUrl.addEventListener('click', async () => {
    const url = safeHttpUrl(state.sourceUrl);
    if (!url) return;
    try {
      await chrome.tabs.create({ url });
    } catch (err) {
      showToast(t('sp.openJobPostFailedToast', { error: err?.message || t('common.unknownError') }), 'error');
    }
  });

  els.btnExtractTab.addEventListener('click', async () => {
    if (!state.activeAbortController) await checkActiveJobTab({ explicit: true });
  });

  els.btnPasteJob.addEventListener('click', () => { void beginManualJob(); });
  els.btnAllowJobSite.addEventListener('click', () => { void chooseJobAccess('allow'); });
  els.btnLoadJobOnce.addEventListener('click', () => { void chooseJobAccess('once'); });
  els.btnPasteJobManually.addEventListener('click', () => { void chooseJobAccess('paste'); });
  els.btnCloseJobAccess.addEventListener('click', closeJobAccess);
  els.jobAccessDialog.addEventListener('cancel', closeJobAccess);
  els.btnAcceptJobCapture.addEventListener('click', () => {
    if (state.capture.status !== 'review' || els.jdTextarea.value.trim().length < 30) return;
    setJobEditorOpen(false);
    state.confirmedCaptureDigest = state.capture.digest;
    setJobCapture({ ...state.capture, status: 'ready', hint: '' });
    void persistActiveSession();
    els.btnGenerate.focus();
  });

  els.btnToggleJobEdit.addEventListener('click', () => {
    const opening = els.jobEditor.hidden;
    setJobEditorOpen(opening);
    if (opening) els.companyInput.focus();
  });

  els.companyInput.addEventListener('input', () => {
    state.companyManual = Boolean(els.companyInput.value.trim());
    updateJobDisplay();
    void persistActiveSession();
  });
  els.jobTitleInput.addEventListener('input', () => {
    state.jobTitleManual = Boolean(els.jobTitleInput.value.trim());
    updateJobDisplay();
    void persistActiveSession();
  });
  els.jdTextarea.addEventListener('input', () => {
    state.jobDescriptionManual = true;
    if (!state.lastResult) {
      const posting = resolveJobIdentity({
        ...previousPosting(state.capturedSourceKey),
        pageTitle: state.pageTitle,
        jobDescription: els.jdTextarea.value,
      });
      if (!state.companyManual) els.companyInput.value = posting.companyName;
      if (!state.jobTitleManual) els.jobTitleInput.value = posting.jobTitle;
    }
    updateJobDisplay();
    setBusy(Boolean(state.activeAbortController));
    void persistActiveSession();
  });

  els.btnGenerate.addEventListener('click', handleOneClickGenerate);
  els.btnOpenPreview.addEventListener('click', () => { void openPreviewFromGesture(); });
  els.btnSavePdf.addEventListener('click', saveDraftPdf);

  els.btnRestoreRevision.addEventListener('click', async () => {
    if (state.activeAbortController || !canRestoreViewingRevision()) return;
    const baseUrl = currentResumeServerUrl();
    const { lastResult: targetDraft, sessionToken: token, viewingVersion: sourceVersion } = state;
    try {
      const res = await companionFetch(
        baseUrl, draftRestorePath(targetDraft, sourceVersion),
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const restored = await res.json();
      if (state.sessionToken !== token || !sameDraftIdentity(state.lastResult, targetDraft)) return;
      if (sameDraftIdentity(state.lastResult, restored) && compareDraftRevisions(restored, state.lastResult) < 0) return;
      state.lastResult = restored;
      state.resumeId = restored.resumeId || '';
      state.resumeServerUrl = baseUrl;
      state.viewingVersion = restored.activeVersion;
      addCommand(reviewActivityText('restore', { version: restored.activeVersion, sourceVersion }));
      renderChatThread();
      renderActiveDraftStrip();
      await persistActiveSession();
      if (state.sessionToken !== token) return;
      await publishPreviewSession({
        result: restored,
        viewingVersion: restored.activeVersion,
        status: 'ready',
        bumpNonce: true,
      });
      showToast(t('sp.restoredVersionToast', { version: restored.activeVersion }), 'success');
    } catch (err) {
      if (state.sessionToken === token) showToast(t('sp.restoreFailedToast', { error: err.message }), 'error');
    }
  });

  // IME-safe Enter to send (Shift+Enter inserts newline)
  els.chatInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.isComposing || event.keyCode === 229) return;
      els.chatForm.requestSubmit();
    }
  });

  els.chatForm.addEventListener('submit', handleChatSubmit);
  els.chatInput.addEventListener('input', () => {
    updateComposerExperienceAction();
    void persistActiveSession();
  });
  els.btnStop.addEventListener('click', () => {
    void stopActiveRun();
  });

  els.btnPickFolder.addEventListener('click', handlePickFolder);
  els.btnClearFolder.addEventListener('click', async () => {
    state.folderSeq += 1;
    await clearSavedFolder();
    state.folder = null;
    renderFolderState();
    showToast(t('sp.clearedFolderToast'), 'info');
  });

  const handleLanguageSwitch = async (nextLang) => {
    const normalized = normalizeLanguage(nextLang);
    if (normalized === getLanguage()) return;
    setLanguage(normalized);
    applySidepanelLanguageUI();
    if (els.settingsDialog.open) {
      if (state.health?.agents?.length) renderAgentsAndModels(state.health.agents);
      else renderModelOptionsForAgent(els.agentSelect.value || 'antigravity', els.modelSelect.value, els.settingEffort.value);
      renderBackendDisclosure();
      void refreshCustomSitePermission();
    }
    try {
      state.settings = await saveSettings({ language: normalized });
    } catch {
      showToast(t('sp.settingsSaveFailedToast'), 'error');
    }
  };
  els.btnToggleLanguage?.addEventListener('click', () => {
    void handleLanguageSwitch(isZh() ? 'en' : 'zh-CN');
  });

  if ('interestForElement' in HTMLButtonElement.prototype && CSS.supports('position-area', 'block-start')) {
    els.btnClearChat.removeAttribute('title');
  }
  els.btnClearChat.addEventListener('click', async () => {
    if (state.activeAbortController || state.messages.length === 0) return;
    try {
      if (els.clearChatHint?.matches(':popover-open')) els.clearChatHint.hidePopover();
    } catch {
      // ignore popover close errors on older runtimes
    }
    state.clearedChatUndo = {
      sessionKey: state.sessionKey,
      messages: [...state.messages],
    };
    state.sessionKey = crypto.randomUUID();
    state.messages = [];
    renderChatThread();
    await persistActiveSession();
    announceScreenReader(
      state.lastResult
        ? t('sp.chatClearedIntactSr')
        : t('sp.chatClearedSr'),
    );
    els.chatMessages.querySelector('.chat-undo-btn')?.focus();
  });

  const readQuickSettings = () => {
    const backend = els.agentSelect.value || DEFAULT_SETTINGS.agentId;
    const isApi = isApiSelection(backend);
    return {
      backend,
      agentId: isApi ? 'api' : backend,
      model: isApi ? '' : els.modelSelect.value,
      customModel: isApi ? apiModelPicker.value : '',
      effort: els.settingEffort.value,
    };
  };
  let initialQuickSettings;
  let connectionBaselines;
  let modelDrafts;
  let editingBackend;
  let localFormOrigin = '';
  let connectionRequest;
  const setConnectionTestStatus = (message = '', error = false) => {
    els.connectionTestStatus.textContent = message;
    els.connectionTestStatus.toggleAttribute('data-error', error);
  };
  const resetConnectionTest = () => {
    connectionRequest?.abort();
    connectionRequest = null;
    els.btnTestConnection.disabled = false;
    setConnectionTestStatus();
  };
  const openSettings = ({ focusModel = false } = {}) => {
    renderSystemPromptStatus();
    connectionBaselines = {
      api: getHostedApiSettings(state.settings),
      local: getLocalApiSettings(state.settings),
    };
    modelDrafts = {
      api: connectionBaselines.api.customModel,
      local: connectionBaselines.local.customModel,
    };
    const backend = selectedBackend(state.settings);
    if ([...els.agentSelect.options].some((o) => o.value === backend)) {
      els.agentSelect.value = backend;
    }
    editingBackend = els.agentSelect.value;
    els.localApiBaseUrl.setCustomValidity('');
    els.localApiBaseUrl.value = connectionBaselines.local.apiBaseUrl;
    localFormOrigin = modelEndpointOrigin(els.localApiBaseUrl.value);
    els.localApiKey.value = connectionBaselines.local.apiKey;
    els.localOnlyInference.checked = state.settings.inferencePolicy === 'local-only';
    apiModelPicker.setValue(modelDrafts[editingBackend]);
    renderModelOptionsForAgent(els.agentSelect.value || 'antigravity', state.settings.model, state.settings.effort);
    renderBackendDisclosure();
    initialQuickSettings = readQuickSettings();
    els.settingsDialog.showModal();
    if (focusModel) {
      const target = els.apiModelField.hidden ? els.modelSelect : els.apiModelSelect;
      target?.focus();
    }
    void refreshLocalModels();
    void refreshCustomSitePermission();

    const selectedHealth = state.health?.agents?.find((a) => a.id === (isApiSelection(editingBackend) ? 'api' : editingBackend));
    if (!state.health || (!isApiSelection(editingBackend) && !selectedHealth?.models?.length)) {
      checkServerHealth({ forceRefresh: true }).catch(() => {});
    }
  };

  els.agentSelect.addEventListener('change', () => {
    if (isApiSelection(editingBackend)) modelDrafts[editingBackend] = apiModelPicker.value;
    editingBackend = els.agentSelect.value;
    if (isApiSelection(editingBackend)) apiModelPicker.setValue(modelDrafts[editingBackend]);
    renderModelOptionsForAgent(els.agentSelect.value, '', els.settingEffort.value || 'low');
    renderBackendDisclosure();
    void refreshLocalModels();
  });
  els.btnRefreshLocalModels.addEventListener('click', refreshLocalModels);
  els.localOnlyInference.addEventListener('change', () => {
    renderBackendDisclosure();
    resetConnectionTest();
    void refreshLocalModels();
  });
  for (const field of [els.localApiBaseUrl, els.localApiKey]) {
    field.addEventListener('input', () => {
      const endpointOrigin = modelEndpointOrigin(els.localApiBaseUrl.value);
      const clearedKey = field === els.localApiBaseUrl && endpointOrigin !== localFormOrigin && Boolean(els.localApiKey.value);
      if (clearedKey) els.localApiKey.value = '';
      localFormOrigin = endpointOrigin;
      els.localApiBaseUrl.setCustomValidity('');
      cancelLocalModelRefresh();
      renderApiModelOptions();
      renderBackendDisclosure();
      resetConnectionTest();
      if (clearedKey) setConnectionTestStatus(t('sp.enterKeyForNewAddress'));
    });
  }
  els.modelSelect.addEventListener('change', () => {
    updateEffortOptionsForSelection(els.settingEffort.value || state.settings.effort || 'low');
  });

  els.btnOpenSettings.addEventListener('click', () => openSettings());
  els.btnModelInline.addEventListener('click', () => openSettings({ focusModel: true }));
  const refreshCaptureAfterPermissionChange = (tabId, explicit = false) => {
    if (state.capture.status !== 'manual' && state.capture.status !== 'archive') {
      scheduleAutoPageCheck(tabId, { explicit, allowRetry: true });
    }
  };
  wireJobBoardPermission(els.btnAtsPermission, els.atsPermissionStatus, () => {
    refreshCaptureAfterPermissionChange(state.capture.tabId);
  });
  let sitePermission;
  let sitePermissionCheck = 0;
  async function refreshCustomSitePermission() {
    if (!els.settingsDialog.open) return;
    const check = ++sitePermissionCheck;
    sitePermission = null;
    els.btnCustomSitePermission.disabled = true;
    els.btnCustomSitePermission.textContent = t('sp.allowThisSite');
    try {
      const tab = await getActiveTab();
      const site = customCareersSite(tab?.url);
      const allowed = site ? await customCareersSiteAllowed(site) : false;
      if (check !== sitePermissionCheck || !els.settingsDialog.open) return;
      if (!site) {
        els.customSitePermissionStatus.textContent = jobBoardPattern(tab?.url)
          ? t('sp.customSiteUseJobBoards')
          : t('sp.customSiteOpenHttps');
        return;
      }
      sitePermission = { site, allowed, tabId: tab.id };
      els.btnCustomSitePermission.disabled = false;
      els.btnCustomSitePermission.textContent = allowed ? t('sp.removeThisSite') : t('sp.allowThisSite');
      els.customSitePermissionStatus.textContent = allowed
        ? t('sp.customSiteAllowed', { host: site.host })
        : t('sp.customSiteAllowOnly', { host: site.host });
    } catch {
      if (check === sitePermissionCheck) {
        els.customSitePermissionStatus.textContent = t('sp.customSiteCheckError');
      }
    }
  }
  els.btnCustomSitePermission.addEventListener('click', async () => {
    if (!sitePermission) return;
    const { site, allowed, tabId } = sitePermission;
    els.btnCustomSitePermission.disabled = true;
    try {
      if (allowed) await removeCustomCareersSite(site);
      else if (await allowCustomCareersSite(site)) {
        const tab = await getActiveTab();
        if (activeTabMatches(tab, tabId) && jobPageOrigin(tab.url) === site.origin) {
          refreshCaptureAfterPermissionChange(tabId, true);
        }
      }
      await refreshCustomSitePermission();
    } catch {
      await refreshCustomSitePermission();
      els.customSitePermissionStatus.textContent = t('sp.customSiteUpdateError');
    }
  });
  const refreshCustomPermissionOnChange = ({ origins = [] }) => {
    if (origins.includes(sitePermission?.site.pattern)) void refreshCustomSitePermission();
  };
  chrome.permissions.onAdded.addListener(refreshCustomPermissionOnChange);
  chrome.permissions.onRemoved.addListener(({ origins = [] }) => {
    refreshCustomPermissionOnChange({ origins });
    for (const [tabId, origin] of state.gestureCaptureOrigins) {
      if (origins.includes(customCareersSite(origin)?.pattern)) state.gestureCaptureOrigins.delete(tabId);
    }
    if (origins.includes(customCareersSite(state.capture.url)?.pattern)) {
      refreshCaptureAfterPermissionChange(state.capture.tabId);
    }
  });
  els.settingsDialog.addEventListener('input', (event) => {
    if ([els.agentSelect, els.modelSelect, els.apiModelSelect, els.apiModelInput, els.settingEffort].includes(event.target)) {
      resetConnectionTest();
    }
  });
  els.btnTestConnection.addEventListener('click', async () => {
    const { backend, agentId, model, customModel, effort } = readQuickSettings();
    if (backend === 'local' && !validateLocalApiUrl()) return;
    const { apiProvider, apiKey, apiBaseUrl, inferencePolicy } = backend === 'local'
      ? localConnectionDraft() : getHostedApiSettings(state.settings);
    resetConnectionTest();
    const request = new AbortController();
    connectionRequest = request;
    els.btnTestConnection.disabled = true;
    setConnectionTestStatus(t('sp.testingSelectedConnection'));
    try {
      await testAgentConnection({
        serverUrl: state.settings.serverUrl, agentId, model: agentId === 'api' ? customModel : model, effort,
        ...(agentId === 'api' ? { apiProvider, apiKey, apiBaseUrl } : {}),
        ...(inferencePolicy && { inferencePolicy }),
        signal: request.signal,
      });
      if (connectionRequest === request) setConnectionTestStatus(t('sp.connectionSuccessful'));
    } catch (error) {
      if (connectionRequest === request) setConnectionTestStatus(error.message, true);
    } finally {
      if (connectionRequest === request) {
        connectionRequest = null;
        els.btnTestConnection.disabled = false;
      }
    }
  });
  els.btnAdvancedSettings.addEventListener('click', async () => {
    try {
      await chrome.runtime.openOptionsPage();
    } catch {
      showToast(t('sp.couldNotOpenAdvanced'), 'error');
    }
  });
  els.btnEditSystemPrompt?.addEventListener('click', async () => {
    const targetUrl = chrome.runtime.getURL('setup/setup.html#system-prompt-block');
    const baseUrl = chrome.runtime.getURL('setup/setup.html');
    try {
      const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
      if (existing[0]?.id) {
        await chrome.tabs.update(existing[0].id, { url: targetUrl, active: true });
        if (existing[0].windowId) await chrome.windows.update(existing[0].windowId, { focused: true });
      } else {
        await chrome.tabs.create({ url: targetUrl });
      }
      if (els.settingsDialog.open) els.settingsDialog.close();
    } catch {
      showToast(t('sp.couldNotOpenAdvanced'), 'error');
    }
  });

  els.settingsDialog.addEventListener('submit', (event) => {
    if (event.submitter?.value === 'save' && els.agentSelect.value === 'local' && !validateLocalApiUrl()) {
      event.preventDefault();
    }
  });
  els.settingsDialog.addEventListener('close', async () => {
    const val = els.settingsDialog.returnValue;
    els.settingsDialog.returnValue = '';
    cancelLocalModelRefresh();
    resetConnectionTest();
    if (val !== 'save') return;

    const draft = readQuickSettings();
    const selectionChanged = draft.backend !== initialQuickSettings.backend;
    const patch = {};
    if (selectionChanged) patch.agentId = draft.agentId;
    if (selectionChanged || draft.model !== initialQuickSettings.model) patch.model = draft.model;
    if (draft.effort !== initialQuickSettings.effort) patch.effort = draft.effort;
    const baseline = connectionBaselines[draft.backend];
    const connectionEdits = {};
    if (baseline && draft.customModel !== baseline.customModel) connectionEdits.customModel = draft.customModel;
    if (draft.backend === 'local') {
      const local = localConnectionDraft();
      const initialPolicy = state.settings.inferencePolicy || '';
      if (local.inferencePolicy !== initialPolicy) patch.inferencePolicy = local.inferencePolicy;
      for (const key of ['apiBaseUrl', 'apiKey']) {
        if (local[key] !== baseline[key]) connectionEdits[key] = local[key];
      }
    }
    let settingsConflict = false;
    try {
      await saveSettings((current) => {
        const hasConnectionEdits = Object.keys(connectionEdits).length > 0;
        if (!selectionChanged && selectedBackend(current) !== draft.backend &&
            (Object.keys(patch).length > 0 || hasConnectionEdits)) {
          settingsConflict = true;
          return {};
        }
        if (!baseline) return patch;
        const connection = draft.backend === 'local' ? getLocalApiSettings(current) : getHostedApiSettings(current);
        if (hasConnectionEdits && (hasChangedApiModelSource(baseline, connection) ||
            (draft.backend === 'local' && baseline.apiKey !== connection.apiKey))) {
          settingsConflict = true;
          return {};
        }
        if (selectionChanged) patch.apiProvider = connection.apiProvider;
        return { ...patch, ...connectionEdits };
      });
      if (settingsConflict) {
        showToast(t('sp.settingsConflictToast'), 'info');
      } else {
        showToast(t('sp.settingsSavedToast'), 'success');
      }
    } catch {
      showToast(t('sp.settingsSaveFailedToast'), 'error');
    }
  });

  els.toastDismiss.addEventListener('click', () => hideToast(true));

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[CUSTOM_CAREERS_ORIGINS_KEY]) {
      const { oldValue = [], newValue = [] } = changes[CUSTOM_CAREERS_ORIGINS_KEY];
      const revoked = oldValue.filter((origin) => !newValue.includes(origin));
      for (const [tabId, origin] of state.gestureCaptureOrigins) {
        if (revoked.includes(origin)) state.gestureCaptureOrigins.delete(tabId);
      }
      if (revoked.includes(jobPageOrigin(state.capture.url))) refreshCaptureAfterPermissionChange(state.capture.tabId);
      void refreshCustomSitePermission();
    }
    if (areaName === 'local' && changes.settings) {
      const previous = state.settings;
      state.settings = settingsWithDefaults(changes.settings.newValue);
      if (state.settings.language !== getLanguage()) {
        setLanguage(state.settings.language);
        applySidepanelLanguageUI();
        if (els.settingsDialog.open) {
          if (state.health?.agents?.length) renderAgentsAndModels(state.health.agents);
          else renderModelOptionsForAgent(els.agentSelect.value || 'antigravity', els.modelSelect.value, els.settingEffort.value);
          renderBackendDisclosure();
          void refreshCustomSitePermission();
        }
      }
      if (els.settingsDialog.open) {
        const previousHosted = getHostedApiSettings(previous);
        const hosted = getHostedApiSettings(state.settings);
        const hostedSourceChanged = hasChangedApiModelSource(previousHosted, hosted);
        if (hostedSourceChanged) {
          connectionBaselines.api = hosted;
          modelDrafts.api = hosted.customModel;
          if (editingBackend === 'api') {
            apiModelPicker.setValue(hosted.customModel);
            renderApiModelOptions(state.health?.agents?.find((agent) => agent.id === 'api'));
            renderBackendDisclosure();
          }
        }
        if (previous.serverUrl !== state.settings.serverUrl ||
            (editingBackend === 'api' && (hostedSourceChanged || previousHosted.apiKey !== hosted.apiKey))) {
          resetConnectionTest();
          if (editingBackend === 'local') void refreshLocalModels();
        }
      }
      renderSystemPromptStatus();
      renderComposerPills();
      if (['serverUrl', 'agentId', 'apiProvider', 'apiKey', 'apiBaseUrl', 'setupComplete', 'inferencePolicy']
        .some((key) => previous[key] !== state.settings[key])) {
        void checkServerHealth().catch(() => {});
      }
      return;
    }

    if (areaName !== 'session') return;
    if (changes[GAP_PREVIEW_KEY]) {
      state.displayedGapPreview = changes[GAP_PREVIEW_KEY].newValue;
      if (state.lastResult?.candidate?.review?.kind === 'job-gaps') renderActiveDraftStrip();
    }
    if (changes[MASTER_CHANGED_KEY]?.newValue?.serverUrl === normalizeServerUrl(state.settings.serverUrl)) {
      state.masterPrompt?.abort();
      state.masterPrompt = null;
      state.keptForMaster = '';
      if (canChatForCapture()) void checkMasterSource();
    }
    const activity = reviewActivityForSession(changes[REVIEW_ACTIVITY_KEY]?.newValue, state);
    if (activity) void receiveReviewActivity(activity).catch(() => {});
    const committed = changes[RESUME_REVISION_COMMITTED_KEY]?.newValue;
    if (committed) {
      applyDraftRevision(committed);
      void applyResumeRevisionCommitToSessions(committed).catch(() => {});
    }

    // Viewer selection and restoration still belong to the side panel that owns
    // that preview. A save is a document update, independent of preview ownership.
    const { oldValue, newValue: next } = changes.previewSession || {};
    if (!next?.serverUrl || next.ownerWindowId !== state.hostWindowId ||
        next.ownerSessionKey !== state.previewOwnerId || currentResumeServerUrl() !== normalizeServerUrl(next.serverUrl) ||
        !sameDraftIdentity(state.lastResult, next.result)) return;
    if (next.lastCommitNonce && next.lastCommitNonce !== oldValue?.lastCommitNonce) {
      applyDraftRevision({ ...next, resumeId: next.result.resumeId });
      return;
    }

    const order = compareDraftRevisions(next.result, state.lastResult);
    const viewingVersion = next.viewingVersion || activeDraftVersion(next.result);
    if (order < 0 || (order === 0 && viewingVersion === state.viewingVersion &&
        activeDraftVersion(next.result) === activeDraftVersion(state.lastResult))) return;
    if (order > 0 || activeDraftVersion(next.result) !== activeDraftVersion(state.lastResult)) {
      state.lastResult = next.result;
    }
    state.viewingVersion = viewingVersion;
    renderActiveDraftStrip();
    void persistActiveSession();
  });

  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (state.hostWindowId !== null && activeInfo.windowId !== state.hostWindowId) return;
    void refreshCustomSitePermission();
    scheduleAutoPageCheck(activeInfo.tabId, { delayMs: 150, allowRetry: true });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (state.hostWindowId !== null && tab.windowId !== state.hostWindowId) return;
    if (changeInfo.url || changeInfo.status === 'loading') {
      if (changeInfo.url && state.gestureCaptureOrigins.get(tabId) !== jobPageOrigin(changeInfo.url)) {
        state.gestureCaptureOrigins.delete(tabId);
      }
      state.tabNavigationTimes.set(tabId, Date.now());
      if (!tab.active) return;
      void refreshCustomSitePermission();
      const delay = tab.status === 'complete' ? 550 : 900;
      scheduleAutoPageCheck(tabId, { delayMs: delay, allowRetry: true });
    } else if (tab.active && changeInfo.status === 'complete' && state.capture.status === 'checking') {
      scheduleAutoPageCheck(tabId, { delayMs: 250, allowRetry: true });
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    state.promptedJobTabs.delete(tabId);
    if (state.jobAccess?.tabId === tabId) closeJobAccess();
    state.tabNavigationTimes.delete(tabId);
    state.gestureCaptureOrigins.delete(tabId);
    if (state.capture.tabId === tabId) parkJobCapture(null);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'CAPTURE_ACTIVE_JOB' || state.browsingResumes || els.experiencesDialog.open ||
        state.activeAbortController || message.windowId !== state.hostWindowId) return;
    void (async () => {
      const active = await getActiveTab().catch(() => null);
      if (!activeTabMatches(active, message.tabId)) return;
      if (!await consumePendingSelection()) scheduleAutoPageCheck(active.id, { explicit: true, allowRetry: true });
    })();
  });
}

function restoreSavedSessionIntoState(savedSession) {
  if (savedSession.sessionKey) {
    state.sessionKey = savedSession.sessionKey;
  }
  if (savedSession.previewOwnerId) state.previewOwnerId = savedSession.previewOwnerId;
  state.lastResult = savedSession.lastResult || null;
  state.resumeId = savedSession.resumeId || savedSession.lastResult?.resumeId || '';
  state.keptForMaster = savedSession.keptForMaster || '';
  state.resumeServerUrl = state.lastResult ? normalizeServerUrl(savedSession.resumeServerUrl || state.settings.serverUrl) : '';
  state.archiveTabUrl = savedSession.archiveTabUrl || '';
  state.archiveTabId = savedSession.archiveTabId ?? null;
  state.manualJobTabId = savedSession.manualJobTabId ?? null;
  state.manualJobTabUrl = savedSession.manualJobTabUrl || '';
  state.capturedSourceKey = savedSession.capturedSourceKey || '';
  state.confirmedCaptureDigest = savedSession.confirmedCaptureDigest || '';
  state.viewingVersion =
    savedSession.viewingVersion || savedSession.lastResult?.activeVersion || null;
  state.sessionUrl =
    savedSession.sessionUrl || normalizeJobUrl(savedSession.lastResult?.sourceUrl || '');
  state.jobSessionUrl = savedSession.jobSessionUrl ?? (!state.archiveTabUrl && isTrackableWebUrl(state.sessionUrl)
    ? normalizeJobUrl(state.sessionUrl) : '');
  state.sourceUrl =
    savedSession.sourceUrl || savedSession.lastResult?.sourceUrl || '';
  state.pageTitle = savedSession.pageTitle || '';
  els.companyInput.value =
    savedSession.company || savedSession.lastResult?.companyName || '';
  els.jobTitleInput.value =
    savedSession.jobTitle || savedSession.lastResult?.jobTitle || '';
  els.jdTextarea.value =
    savedSession.jobDescription ?? savedSession.lastResult?.jobDescription ?? '';
  state.messages = Array.isArray(savedSession.messages) ? savedSession.messages : [];
  state.clearedChatUndo = null;
  restoreReviewInputs(state.messages);
  els.chatInput.value = savedSession.composerText || '';
  state.companyManual = savedSession.companyManual === true;
  state.jobTitleManual = savedSession.jobTitleManual === true;
  state.jobDescriptionManual = savedSession.jobDescriptionManual === true;
  updateJobDisplay();
  renderActiveDraftStrip();
  renderRunStrip();
  renderChatThread();
  void recoverReviewActivity().catch(() => {});
  if (state.resumeId && state.health && !state.health.masters?.length) applyHealthResponse(state.health);
}

async function initializeEditorSession(tab) {
  const tabUrl = isTrackableWebUrl(tab?.url) ? normalizeJobUrl(tab.url) : '';
  const [windowSession, { previewSession }, { lastPreviewSession }] = await Promise.all([
    readWindowSession(state.hostWindowId),
    chrome.storage.session.get('previewSession'),
    chrome.storage.local.get('lastPreviewSession'),
  ]);
  const fallback = previewSession?.result ? previewSession : lastPreviewSession;
  const fallbackUrl = normalizeJobUrl(fallback?.result?.sourceUrl);
  const canUsePreview = fallback?.result && normalizeServerUrl(fallback.serverUrl) === currentResumeServerUrl() &&
    (fallback.ownerWindowId === state.hostWindowId || (tabUrl && fallbackUrl === tabUrl));
  const saved = windowSession || (canUsePreview ? {
    lastResult: fallback.result,
    resumeServerUrl: fallback.serverUrl,
    previewOwnerId: fallback.ownerSessionKey,
    sessionUrl: fallbackUrl,
    viewingVersion: fallback.viewingVersion,
  } : null);
  if (saved) restoreSavedSessionIntoState(saved);
}

async function init() {
  await loadSettings();
  renderFolderState();
  renderChatThread();
  updateJobDisplay();

  if (isFolderPickerSupported()) {
    const seq = state.folderSeq;
    void getSavedFolder().then((folder) => {
      if (state.folderSeq !== seq || !folder) return;
      state.folder = folder;
      renderFolderState();
    });
  }

  const win = await chrome.windows.getCurrent().catch(() => null);
  const tab = await getActiveTab().catch(() => null);
  state.hostWindowId = win?.id ?? tab?.windowId ?? null;
  state.displayedGapPreview = (await chrome.storage.session.get(GAP_PREVIEW_KEY))[GAP_PREVIEW_KEY];
  wireEvents();

  const healthPromise = checkServerHealth();
  try {
    await initializeEditorSession(tab);
  } finally {
    state.initializing = false;
    void refreshActiveResume();
    if (!await consumePendingSelection()) void checkActiveJobTab();
  }
  await healthPromise;
  await resumeWindowRun();
}

init();

import {
  clearSavedFolder,
  getSavedFolder,
  isFolderPickerSupported,
  pickOutputFolder,
  requestFolderPermission,
  writePdfToFolder,
} from './folder-store.js';
import { wireExperienceLibrary } from './experience-library.js';
import { getCliEffortOptions, getCliModelHint, getSavedApiModel } from './model-options.js';
import { discoverLocalModels } from '../local-models.js';
import { createApiModelPicker } from '../model-picker.js';
import { testAgentConnection } from '../agent-connection.js';
import { draftPdfPath, draftRestorePath, resumeFilePath } from '../resume-artifacts.js';
import { wireResumeLibrary } from './resume-library.js';
import { displayUrlHost, safeHttpUrl } from './resume-positions.js';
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
  browsingResumes: false,
  resumeId: '',
  resumeServerUrl: '',
  archiveTabUrl: '',
  inlineResumeOpen: false,
  inlineResumeRequest: null,
  lastResult: null,
  viewingVersion: null,
  messages: [], // { role: 'user'|'assistant', text, intent?, result?, missingKeywords?, impactGaps? }
  clearedChatUndo: null,
  savingExperiences: new Set(),
  navDebounceTimer: null,
  navRetryTimer: null,
  navCheckSeq: 0,
  initializing: true,
  toastReturnFocusEl: null,
  toastTimer: null,
};

const els = {
  btnStatusDot: document.getElementById('btn-status-dot'),
  statusShort: document.getElementById('status-short'),
  btnReconnect: document.getElementById('btn-reconnect'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  experiencesDialog: document.getElementById('experiences-dialog'),
  btnSaveExperience: document.getElementById('btn-save-experience'),
  alertStrip: document.getElementById('alert-strip'),
  alertStripText: document.getElementById('alert-strip-text'),
  btnRetryHealth: document.getElementById('btn-retry-health'),

  jobHeadline: document.getElementById('job-headline'),
  filenamePreview: document.getElementById('filename-preview-text'),
  jdCountBadge: document.getElementById('jd-count-badge'),
  btnOpenJobUrl: document.getElementById('btn-open-job-url'),
  btnExtractTab: document.getElementById('btn-extract-tab'),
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
  revisionBar: document.getElementById('revision-bar'),
  btnRestoreRevision: document.getElementById('btn-restore-revision'),

  chatToolbar: document.getElementById('chat-toolbar'),
  clearChatHint: document.getElementById('clear-chat-hint'),
  chatMessages: document.getElementById('chat-messages'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  btnSend: document.getElementById('btn-send'),
  btnStop: document.getElementById('btn-stop'),
  btnPickFolderInline: document.getElementById('btn-pick-folder-inline'),
  btnModelInline: document.getElementById('btn-model-inline'),
  btnClearChat: document.getElementById('btn-clear-chat'),

  editorJobStrip: document.getElementById('editor-job-strip'),
  editorChat: document.getElementById('editor-chat'),
  editorContextNote: document.getElementById('editor-context-note'),
  editorInlinePreview: document.getElementById('editor-inline-preview'),
  editorInlineVersion: document.getElementById('editor-inline-version'),
  editorInlineStatus: document.getElementById('editor-inline-status'),
  editorInlineStage: document.getElementById('editor-inline-stage'),
  btnCloseInlinePreview: document.getElementById('btn-close-inline-preview'),
  resumeActionDialog: document.getElementById('resume-action-dialog'),

  settingsDialog: document.getElementById('settings-dialog'),
  btnAdvancedSettings: document.getElementById('btn-advanced-settings'),
  agentSelect: document.getElementById('agent-select'),
  cliModelField: document.getElementById('cli-model-field'),
  modelSelect: document.getElementById('model-select'),
  modelDiscoveryHint: document.getElementById('model-discovery-hint'),
  apiModelField: document.getElementById('api-model-field'),
  apiModelSelect: document.getElementById('api-model-select'),
  apiModelInput: document.getElementById('api-model-input'),
  apiModelHint: document.getElementById('api-model-hint'),
  localApiFields: document.getElementById('local-api-fields'),
  localApiBaseUrl: document.getElementById('local-api-base-url'),
  localApiKey: document.getElementById('local-api-key'),
  btnRefreshLocalModels: document.getElementById('btn-refresh-local-models'),
  settingEffort: document.getElementById('setting-effort'),
  btnTestConnection: document.getElementById('btn-test-connection'),
  connectionTestStatus: document.getElementById('connection-test-status'),
  selectedFolderName: document.getElementById('selected-folder-name'),
  btnPickFolder: document.getElementById('btn-pick-folder'),
  btnClearFolder: document.getElementById('btn-clear-folder'),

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

const TITLE_NOISE_RE =
  /\s*[\(\[]\s*(?:remote(?:\s+work)?|hybrid|on[-\s]?site|canada|usa?|uk|toronto|vancouver|montreal|ontario|north\s+america|req(?:uisition)?\s*#?\s*\w+|job\s*id\s*[:#]?\s*\w+|\d{4})[^)\]]*[\)\]]/gi;

const TITLE_TRAILING_NOISE_RE =
  /(?:[-–—|,\s]+(?:remote(?:\s+work)?|hybrid|on[-\s]?site|canada|toronto|ontario|usa?|united\s+states))+$/i;

function slugifyClient(raw, fallback, maxLen, { stripCorp = false, stripTitleNoise = false } = {}) {
  let value = String(raw || '').trim();
  if (!value) return fallback;
  if (stripTitleNoise) {
    value = value.replace(TITLE_NOISE_RE, '').replace(TITLE_TRAILING_NOISE_RE, '').trim();
  }
  value = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/\+/g, ' plus ')
    .replace(/#/g, ' sharp ');
  if (stripCorp) {
    value = value.replace(
      /\b(inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|llc|plc|co\.?|company|technologies|labs?)\s*$/i,
      '',
    );
  }
  let slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (!slug) return fallback;
  if (slug.length > maxLen) {
    const truncated = slug.slice(0, maxLen);
    const lastDash = truncated.lastIndexOf('-');
    slug = lastDash >= Math.floor(maxLen * 0.5) ? truncated.slice(0, lastDash) : truncated;
    slug = slug.replace(/-+$/g, '');
  }
  return slug || fallback;
}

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
  const company = els.companyInput.value.trim();
  const title = els.jobTitleInput.value.trim();
  const jdLen = els.jdTextarea.value.trim().length;

  if (company && title) {
    els.jobHeadline.textContent = `${company} · ${title}`;
  } else if (title) {
    els.jobHeadline.textContent = title;
  } else if (company) {
    els.jobHeadline.textContent = company;
  } else if (jdLen > 0) {
    els.jobHeadline.textContent = 'Job loaded (auto-detect company & title)';
  } else {
    els.jobHeadline.textContent = 'Open a job tab or click Edit to paste JD';
  }

  if (state.lastResult?.pdfFilename && !state.companyManual && !state.jobTitleManual) {
    els.filenamePreview.textContent = state.lastResult.pdfFilename;
  } else {
    const companySlug = company ? slugifyClient(company, '<auto>', 36, { stripCorp: true }) : '<auto>';
    const titleSlug = title ? slugifyClient(title, '<auto>', 48, { stripTitleNoise: true }) : '<auto>';
    els.filenamePreview.textContent = `resume-${companySlug}-${titleSlug}.pdf`;
  }
  els.jdCountBadge.textContent = `${jdLen.toLocaleString()} chars`;
  const sourceUrl = safeHttpUrl(state.sourceUrl);
  els.btnOpenJobUrl.hidden = !sourceUrl;
  if (sourceUrl) {
    const host = displayUrlHost(sourceUrl);
    els.btnOpenJobUrl.title = host ? `Open job post (${host})` : 'Open job post';
  } else {
    els.btnOpenJobUrl.title = 'Open job post';
  }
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
      archiveTabUrl: state.archiveTabUrl,
      inlineResumeOpen: state.inlineResumeOpen,
      lastResult: state.lastResult,
      viewingVersion: state.viewingVersion,
      composerText: els.chatInput.value,
      messages: state.messages.slice(-40),
    });
  } catch (error) {
    if (/quota/i.test(error.message)) {
      showToast('Chrome session storage is full. Recent conversation changes could not be saved.', 'error');
    }
  }
}

function resetSession() {
  const hadScopedResume = Boolean(state.resumeId);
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
  state.inlineResumeOpen = false;
  clearInlineResumePreview();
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
  if (state.inlineResumeOpen) void renderInlineResumePreview();
  return true;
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
    const response = await fetch(`${serverUrl}/api/resumes/${encodeURIComponent(resumeId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return;
    const { kind, resumeId: returnedId, draft: result } = await response.json();
    if (kind !== 'draft' || returnedId !== resumeId || state.sessionToken !== sessionToken ||
        state.lastResult !== lastResult || state.activeAbortController) return;
    if (applyDraftRevision({ serverUrl, resumeId, result }, { refresh: true })) await persistActiveSession();
  } catch {
    // Keep the cached draft available while the companion cannot be reached.
  }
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

function clearInlineResumePreview() {
  state.inlineResumeRequest?.abort();
  state.inlineResumeRequest = null;
  els.editorInlinePreview.hidden = true;
  els.editorInlineStage.replaceChildren();
}

async function renderInlineResumePreview() {
  clearInlineResumePreview();
  if (!state.inlineResumeOpen || state.browsingResumes || !state.lastResult) return;

  const version = state.viewingVersion || activeDraftVersion(state.lastResult);
  const { pdf, tex } = draftViewAssets(state.lastResult, version);
  els.editorInlinePreview.hidden = false;
  els.editorInlineVersion.textContent = `v${version}${tex && !pdf ? ' · LaTeX' : ''}`;
  els.editorInlineStatus.removeAttribute('data-error');
  if (!pdf && !tex) {
    els.editorInlineStatus.textContent = 'No local preview is available for this revision.';
    return;
  }

  const controller = new AbortController();
  state.inlineResumeRequest = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
  const url = `${currentResumeServerUrl()}${pdf || tex}`;
  els.editorInlineStatus.textContent = pdf ? 'Rendering PDF…' : 'Loading LaTeX…';
  try {
    if (pdf) {
      const { renderPdfPreview } = await import('./pdf-preview.js');
      signal.throwIfAborted();
      await renderPdfPreview({ pdfUrl: url, containerEl: els.editorInlineStage, signal, forceReload: true });
    } else {
      const response = await fetch(url, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const source = await response.text();
      signal.throwIfAborted();
      const pre = document.createElement('pre');
      pre.textContent = source;
      els.editorInlineStage.append(pre);
    }
    signal.throwIfAborted();
    els.editorInlineStatus.textContent = '';
  } catch (error) {
    if (!controller.signal.aborted) {
      els.editorInlineStatus.setAttribute('data-error', '');
      els.editorInlineStatus.textContent = `Could not load the resume preview. ${error.message}`;
    }
  } finally {
    if (state.inlineResumeRequest === controller) state.inlineResumeRequest = null;
  }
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
  if (state.folder) {
    els.btnPickFolderInline.textContent = `Folder: ${state.folder.name}`;
  } else {
    els.btnPickFolderInline.textContent = 'Folder: Save As';
  }
  const agentName = getActiveAgentDisplayName();
  const effectiveModel = getEffectiveModel();
  const activeAgent = state.health?.agents?.find((a) => a.id === state.settings.agentId);
  const activeModels = (state.settings.agentId === 'api'
    ? activeAgent?.providers?.[state.settings.apiProvider]?.models
    : activeAgent?.models) || [];
  const matchedModel = activeModels.find((m) => m.id === effectiveModel);
  let modelLabel =
    effectiveModel === 'cli-default'
      ? 'CLI default'
      : matchedModel?.label || effectiveModel || (state.settings.agentId === 'antigravity' ? 'Auto Fast' : 'default');
  if (state.settings.agentId === 'antigravity' && state.settings.effort && effectiveModel !== 'cli-default') {
    const supportsEffort = !matchedModel || !Array.isArray(matchedModel.efforts) || matchedModel.efforts.length > 0;
    if (supportsEffort) {
      modelLabel = `${modelLabel} (${state.settings.effort})`;
    }
  }
  els.btnModelInline.textContent = `${agentName} · ${modelLabel}`;
  els.chatToolbar.hidden = state.messages.length === 0;
  updateComposerExperienceAction();
}

function renderFolderState() {
  if (!isFolderPickerSupported()) {
    els.selectedFolderName.textContent = 'Unavailable (uses Save As window)';
    els.btnPickFolder.disabled = true;
    els.btnClearFolder.hidden = true;
  } else if (!state.folder) {
    els.selectedFolderName.textContent = 'Not selected (uses Save As window)';
    els.btnPickFolder.textContent = 'Choose';
    els.btnClearFolder.hidden = true;
  } else {
    const suffix = state.folder.permission === 'granted' ? ' (ready)' : ' (re-confirm on save)';
    els.selectedFolderName.textContent = `${state.folder.name}${suffix}`;
    els.btnPickFolder.textContent = 'Change';
    els.btnClearFolder.hidden = false;
  }
  renderComposerPills();
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(['settings', 'cachedHealthAgents']);
  state.settings = settingsWithDefaults(stored.settings);
  if (!state.health && Array.isArray(stored.cachedHealthAgents) && stored.cachedHealthAgents.length > 0) {
    state.health = { agents: stored.cachedHealthAgents };
    renderAgentsAndModels(stored.cachedHealthAgents);
  }
  renderComposerPills();
}

function setConnectionStatus(connState, shortLabel, alertText = '') {
  els.btnStatusDot.dataset.state = connState;
  els.statusShort.textContent = shortLabel;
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
      opt.textContent = 'Default (fixed for this model)';
      els.settingEffort.append(opt);
      els.settingEffort.value = '';
      els.settingEffort.disabled = true;
      return;
    }

    for (const tier of efforts) {
      const opt = document.createElement('option');
      opt.value = tier;
      opt.textContent =
        efforts.length === 1 ? `${EFFORT_LABELS[tier] || tier} (only tier)` : EFFORT_LABELS[tier] || tier;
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
    ['low', 'Low (fastest)'],
    ['medium', 'Medium'],
    ['high', 'High'],
    ['xhigh', 'Extra High'],
    ['', 'Auto (default)'],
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
      field.setCustomValidity('Enter an HTTP or HTTPS URL with the local server port.');
    }
  }
  return field.reportValidity();
}

function renderApiModelOptions(apiAgent) {
  const local = els.agentSelect.value === 'local';
  const provider = local ? 'local' : getHostedApiSettings(state.settings).apiProvider;
  const providerMeta = apiAgent?.providers?.[provider];
  const providerLabel = API_PROVIDER_LABELS[provider] || provider;
  const models = local ? state.localModelResult?.models || [] : providerMeta?.models || [];
  const defaultLabel = local
    ? (models.length === 1 ? 'Auto (only available model)' : 'Select a model')
    : 'Provider default';
  apiModelPicker.setModels(models, defaultLabel);
  els.btnRefreshLocalModels.disabled = Boolean(state.localModelRequest);
  if (!local) {
    els.apiModelHint.textContent = `Choose a ${providerLabel} model or enter its ID.`;
  } else if (state.localModelRequest) {
    els.apiModelHint.textContent = 'Loading models from your local server…';
  } else if (state.localModelResult?.error) {
    els.apiModelHint.textContent = `${state.localModelResult.error} You can enter a model ID manually.`;
  } else if (models.length === 1) {
    els.apiModelHint.textContent = 'One model found on your local server.';
  } else if (models.length > 0) {
    els.apiModelHint.textContent = `Choose from ${models.length} models on your server, or enter a model ID.`;
  } else if (state.localModelResult) {
    els.apiModelHint.textContent = 'No models listed. Load a model on your local server and try again, or enter its ID.';
  } else {
    els.apiModelHint.textContent = 'Load models from the URL above, or enter a model ID.';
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
    const models = await discoverLocalModels({ serverUrl, baseUrl: apiBaseUrl, apiKey, signal: request.signal });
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
    defaultOpt.textContent = 'Auto Fast — Gemini 3.8 Flash';
    els.modelSelect.append(defaultOpt);

    const cliDefaultOpt = document.createElement('option');
    cliDefaultOpt.value = 'cli-default';
    cliDefaultOpt.textContent = 'Antigravity CLI default';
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
    defOpt.textContent = 'CLI default';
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
      els.agentSelect.append(new Option('Direct API', 'api'), new Option('Local URL', 'local'));
      continue;
    }
    const opt = document.createElement('option');
    opt.value = agent.id;
    const tag = agent.installed === false ? ' (not installed)' : '';
    opt.textContent = `${agent.label}${tag}`;
    els.agentSelect.append(opt);
  }
  if ([...els.agentSelect.options].some((option) => option.value === activeAgentVal)) {
    els.agentSelect.value = activeAgentVal;
  }
  renderModelOptionsForAgent(els.agentSelect.value || 'antigravity', activeModelVal, activeEffortVal);
}

function triggerServerWarmup() {
  if ((state.settings.agentId || 'antigravity') !== 'antigravity') return;
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  fetch(`${baseUrl}/api/warmup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agentId: 'antigravity',
      model: state.settings.model || '',
      effort: state.settings.effort || '',
    }),
  }).catch(() => {});
}

function applyHealthResponse(health) {
  if (!health) {
    state.health = null;
    const envName = isMacClient() ? 'macOS Terminal' : 'WSL';
    setConnectionStatus(
      'offline',
      'Offline',
      `Companion server offline. Run ./scripts/install-autostart.sh or ./scripts/start-server.sh in ${envName}.`,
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
    setConnectionStatus('auth-needed', 'Choose resume', 'Finish setup by choosing your own PDF or LaTeX resume. Click the resume icon beside Reconnect.');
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
        ? 'LaTeX (MacTeX/BasicTeX) not found on macOS.'
        : 'TeX Live compiler not found in WSL.';
    setConnectionStatus('offline', 'No TeX', installHint);
    return false;
  }
  if (activeAgent?.id === 'api') {
    if (apiReady) {
      setConnectionStatus('ready', 'Ready');
      return true;
    }
    const providerName = apiProviderMeta?.label || apiProvider.toUpperCase();
    const envVar = apiProviderMeta?.envVar || `${apiProvider.toUpperCase()}_API_KEY`;
    setConnectionStatus(
      'auth-needed',
      'API key',
      `Open Advanced settings to add a ${providerName} API key, or set ${envVar} on the companion.`,
    );
    return false;
  }
  if (!activeAgent?.installed) {
    setConnectionStatus(
      'offline',
      `No ${activeAgent?.id || 'CLI'}`,
      activeAgent?.message || `${activeAgent?.label || 'AI CLI'} not found in ${shellHint}.`,
    );
    return false;
  }
  if (!activeAgent?.authenticated) {
    const loginCmd =
      activeAgent.id === 'claude' ? 'claude login' : activeAgent.id === 'codex' ? 'codex login' : 'agy';
    setConnectionStatus(
      'auth-needed',
      'Sign in',
      `Run \`${loginCmd}\` once in ${shellHint} to sign in, then click Reconnect.`,
    );
    return false;
  }
  setConnectionStatus('ready', 'Ready');
  return true;
}

async function checkServerHealth({ allowAutoWake = true, forceRefresh = false } = {}) {
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  const checkId = ++state.healthCheckId;
  setConnectionStatus('checking', 'Checking…');

  const fetchHealth = async () => {
    const qs = forceRefresh ? '?refresh=1' : '';
    const res = await fetch(`${baseUrl}/api/health${qs}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  let health = null;
  try {
    health = await fetchHealth();
  } catch {
    if (checkId === state.healthCheckId && allowAutoWake && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) {
      setConnectionStatus('checking', 'Waking…');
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
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  const checkId = ++state.healthCheckId;
  els.btnReconnect.disabled = true;
  els.btnReconnect.classList.add('is-spinning');
  setConnectionStatus('checking', 'Reconnecting…');

  const callReconnect = async () => {
    const res = await fetch(`${baseUrl}/api/reconnect`, {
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
      const fallback = await fetch(`${baseUrl}/api/health?refresh=1`, { cache: 'no-store' });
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
        setConnectionStatus('checking', 'Waking…');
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
        showToast(`Reconnected (${getActiveAgentDisplayName()} ready).`, 'success');
      } else if (!health) {
        showToast('Could not reach local companion server.', 'error');
      } else {
        showToast(els.alertStripText.textContent || 'Server reachable, but backend needs setup.', 'info');
      }
    }
    return isReady;
  } finally {
    els.btnReconnect.disabled = false;
    els.btnReconnect.classList.remove('is-spinning');
  }
}

function renderActiveDraftStrip() {
  const result = state.lastResult;
  if (!result) {
    els.btnOpenPreview.hidden = true;
    els.btnSavePdf.hidden = true;
    els.draftStrip.hidden = true;
    els.btnGenerate.textContent = 'Generate Resume';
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
  els.btnSavePdf.hidden = !pdf;
  els.btnGenerate.textContent = 'Regenerate Fresh';
  els.draftStrip.hidden = false;
  const viewedRevision = revisions.find(({ version }) => version === state.viewingVersion);
  const pageCount = viewedRevision?.pageCount ?? result.pageCount;
  const overfullCount = viewedRevision?.overfullHboxCount ?? result.overfullHboxCount ?? 0;
  const warn = overfullCount > 0 ? ` · ${overfullCount} overfull` : '';
  els.draftPageBadge.textContent = pdf ? `${pageCount ?? 1}p${warn}` : tex ? 'LaTeX only' : 'No preview';
  els.draftPageBadge.classList.toggle('is-warn', Boolean(pdf && pageCount !== 1));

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
      if (state.inlineResumeOpen) {
        void renderInlineResumePreview();
        return;
      }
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
    els.btnRestoreRevision.textContent = `Use v${state.viewingVersion}`;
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
  if (result?.readOnly) return 'This archived resume is read-only. Refresh the job tab to start a new draft.';
  if (!result || !state.viewingVersion || state.viewingVersion === activeDraftVersion(result)) return '';
  const current = `Return to v${activeDraftVersion(result)} to edit`;
  return canRestoreViewingRevision() ? `${current}, or use v${state.viewingVersion} as active.` : `${current}.`;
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
    msg.textContent = hasDraft ? 'Chat cleared · Your resume draft is intact.' : 'Chat cleared.';

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'btn btn-secondary btn-xs chat-undo-btn';
    undoBtn.textContent = 'Undo';
    undoBtn.addEventListener('click', async () => {
      if (state.activeAbortController || !state.clearedChatUndo) return;
      state.sessionKey = state.clearedChatUndo.sessionKey;
      state.messages = state.clearedChatUndo.messages;
      state.clearedChatUndo = null;
      renderChatThread();
      await persistActiveSession();
      announceScreenReader('Chat restored.');
      els.chatInput.focus();
    });

    banner.append(msg, undoBtn);
    frag.append(banner);
  }

  const empty = document.createElement('div');
  empty.className = 'chat-empty';

  const heading = document.createElement('p');
  heading.className = 'chat-empty-title';
  heading.textContent = hasDraft ? 'Ready to refine' : 'Ready to tailor';

  const body = document.createElement('p');
  body.className = 'chat-empty-body';
  body.textContent = hasDraft
    ? 'Your current resume draft is still active. Ask for edits, feedback, or tailored tweaks below.'
    : 'Click Generate Resume above for a tailored 1-page PDF, or start with a quick prompt below.';

  const suggestions = document.createElement('div');
  suggestions.className = 'chat-suggestions';
  suggestions.setAttribute('role', 'group');
  suggestions.setAttribute('aria-label', 'Suggested prompts');

  const prompts = hasDraft
    ? [
      'Tighten bullets for a cleaner 1-page fit',
      'Check for missing keywords from this JD',
      'Strengthen impact metrics in my top role',
    ]
    : [
      'Assess my fit for this role',
      'Highlight the top skills to emphasize',
      'Suggest 2–3 bullet edits for this JD',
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

  const shortcut = document.createElement('p');
  shortcut.className = 'chat-empty-shortcut';
  shortcut.textContent = 'Press Enter to send · Shift+Enter for new line';

  empty.append(heading, body, suggestions, shortcut);
  frag.append(empty);
  els.chatMessages.replaceChildren(frag);
}

function appendSaveExperience(container, outcome) {
  const token = outcome.saveExperience;
  const feedback = document.createElement('p');
  feedback.setAttribute('role', 'status');
  if (outcome.experienceSaved) {
    feedback.textContent = 'Experience saved.';
    container.append(feedback);
    return;
  }

  const preview = document.createElement('p');
  if (typeof outcome.saveExperienceText === 'string' && outcome.saveExperienceText) {
    preview.textContent = 'Experience to save · ' + outcome.saveExperienceText;
    container.append(preview);
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary btn-xs msg-save-experience';
  button.textContent = 'Save experience';
  button.disabled = state.savingExperiences.has(token);
  button.addEventListener('click', async () => {
    if (state.savingExperiences.has(token)) return;
    const { sessionKey } = state;
    state.savingExperiences.add(token);
    button.disabled = true;
    feedback.textContent = 'Saving experience…';
    try {
      const response = await fetch(`${normalizeServerUrl(state.settings.serverUrl)}/api/chat/experience`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        body: JSON.stringify({ token, sessionKey }),
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404 || response.status === 409) {
        feedback.textContent = 'This experience can no longer be saved from this edit.';
        return;
      }
      if (!response.ok || (await response.json()).ok !== true) throw new Error('Save failed');
      outcome.experienceSaved = true;
      preview.remove();
      button.remove();
      feedback.textContent = 'Experience saved.';
      if (sessionKey === state.sessionKey) await persistActiveSession();
    } catch {
      feedback.textContent = 'Could not save the experience. Try again.';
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
  const message = data?.error || `Companion returned HTTP ${response.status}. Try again.`;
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
  existingMessage = null,
  remainingConfirmToken = '',
  remainingOverflowEditable = false,
  remainingShortenTargets = [],
} = {}) {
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
  state.companyManual = false;
  state.jobTitleManual = false;
  updateJobDisplay();
  renderActiveDraftStrip();
  if (state.inlineResumeOpen) void renderInlineResumePreview();

  const fullDownloadUrl = `${baseUrl}${draftPdfPath(donePayload, activeDraftVersion(donePayload))}`;
  if (state.folder?.handle && state.folder.permission === 'granted') {
    try {
      await savePdfToSelectedFolder(fullDownloadUrl, donePayload.pdfFilename, { interactive: false });
    } catch {
      // non-fatal; user can still click Save PDF
    }
  }

  if (state.sessionToken !== mySessionToken) return;

  const summaryText =
    donePayload.reply ||
    (donePayload.changeSummary?.length
      ? donePayload.changeSummary.map((c) => `- ${c}`).join('\n')
      : donePayload.editOutcomes?.length ? '' : `Generated \`${donePayload.pdfFilename}\` (${donePayload.pageCount ?? 1} page).`);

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
    openWindow: !state.browsingResumes && !state.inlineResumeOpen,
    focusWindow: intent === 'generate',
  });

  if (state.settings.autoSaveAs && intent === 'generate' && !state.browsingResumes) {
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
    if (options.length && !selected.length) throw new Error('Select a change before re-previewing.');
    if (edits.some(({ text }) => !text.trim())) throw new Error('Enter wording before re-previewing.');
    const body = { token, sessionKey: state.sessionKey, edits, repreviewOnLatest };
    if (selected.length && selected.length < options.length) body.selectedOperationIds = selected;
    if (msg.shortenDrafts) {
      const targets = new Map((msg.shortenTargets || []).map((target) => [target.targetId, target.text]));
      body.extraShortens = Object.entries(msg.shortenDrafts)
        .filter(([targetId, text]) => text.trim() !== targets.get(targetId)?.trim())
        .map(([targetId, text]) => ({ targetId, text }));
      if (body.extraShortens.some(({ text }) => !text.trim())) throw new Error('Enter wording for the selected bullet or choose Keep original.');
    }
    if (feedback) feedback.textContent = 'Checking one-page layout…';
    const response = await fetch(`${baseUrl}/api/chat/preview-confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
      body: JSON.stringify(body), signal: AbortSignal.timeout(45_000),
    });
    const data = await response.json().catch(() => null);
    if (state.sessionToken !== mySessionToken || msg.confirmToken !== token) return;
    if (!response.ok || !data) {
      await showReviewRequestError(msg, response, data, feedback);
      return;
    }
    if (!data.confirmToken || (!data.ok && !data.overflow)) throw new Error('Companion returned an incomplete preview. Try again.');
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
      msg.text = data.message || 'Still over one page. Shorten the wording or trim another bullet below, then re-preview.';
    } else {
      msg.intent = msg.result ? 'edit' : 'confirm';
      delete msg.overflowCandidates;
      msg.text = 'Preview fits on one page. Review the wording below and click Apply to update your resume.';
    }
    renderChatThread();
    await persistActiveSession();
  } catch (error) {
    if (feedback) feedback.textContent = error?.message || 'Could not re-preview the edit. Try again.';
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
      const response = await fetch(`${baseUrl}/api/chat/discard-confirm`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', redirect: 'error',
        body: JSON.stringify({ token, sessionKey: state.sessionKey }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        if (!['RESUME_PREVIEW_SUPERSEDED', 'RESUME_CONFIRM_UNAVAILABLE'].includes(data?.code)) {
          if (feedback) feedback.textContent = data?.error || 'Could not discard this preview. Try again.';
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
        ? { ...item, status: 'discarded', message: 'Discarded without saving.' } : item);
    }
    if (!msg.result) {
      msg.intent = 'discarded';
      msg.text = 'Discarded pending changes.';
    }
    renderChatThread();
    await persistActiveSession();
  } catch (error) {
    if (feedback) feedback.textContent = error?.message || 'Could not discard the preview.';
  } finally {
    endReviewRequest(msg);
  }
}

function appendReviewRecovery(actions, msg) {
  if (!msg.reviewUnavailable) return;
  const reuse = document.createElement('button');
  reuse.type = 'button';
  reuse.className = 'btn btn-secondary btn-xs';
  reuse.textContent = 'Continue in chat';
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
  button.textContent = 'Retry to fit one page';
  button.disabled = Boolean(state.activeAbortController || editorRestriction());
  button.addEventListener('click', () => {
    void handleChatSubmit(new Event('submit'), {
      text: `${prior.text}\n\n${fitInstruction}`,
      displayText: 'Retry this edit on one page',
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
    label.textContent = `Edit wording (${item.target || 'Resume'})`;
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
    title.textContent = 'Shorten an existing bullet';
    const choices = document.createElement('select');
    choices.setAttribute('aria-label', title.textContent);
    choices.add(new Option('Choose a bullet…', ''));
    const editorsHost = document.createElement('div');
    editorsHost.className = 'msg-edit-shorten-list';

    const mountShortenEditor = (target, initialText) => {
      if (shortenAreas.has(target.targetId)) return;
      const box = document.createElement('div');
      box.className = 'msg-edit-overflow-item';
      const label = document.createElement('label');
      label.textContent = `Shorten existing bullet (${target.label})`;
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
      removeBtn.textContent = 'Keep original';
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
  repreviewBtn.textContent = msg.versionConflict ? 'Re-preview on latest' : 'Re-preview (1-page check)';
  repreviewBtn.disabled = Boolean(msg.reviewUnavailable);
  const discardBtn = document.createElement('button');
  discardBtn.type = 'button';
  discardBtn.className = 'btn btn-ghost btn-xs';
  discardBtn.textContent = 'Discard';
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
  dirtyHint.textContent = 'Re-preview your wording before applying.';
  const selectedIds = () => confirmable.filter((o) => o.selected !== false).map((o) => o.operationId);
  const syncApplyButton = () => {
    const chosen = selectedIds();
    const dirty = Object.keys(msg.wordingDrafts || {}).length > 0;
    dirtyHint.hidden = !dirty || msg.reviewUnavailable;
    applyBtn.textContent = confirmable.length >= 2
      ? `Apply selected (${chosen.length})`
      : 'Apply to resume';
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
  discardBtn.textContent = 'Discard';

  const feedback = document.createElement('p');
  feedback.setAttribute('role', 'status');

  applyBtn.addEventListener('click', async () => {
    if (applyBtn.disabled || !beginReviewRequest(msg)) return;
    const chosen = selectedIds();
    if (confirmable.length >= 2 && !chosen.length) {
      feedback.textContent = 'Select at least one item to apply.';
      endReviewRequest(msg);
      return;
    }
    const mySessionToken = state.sessionToken;
    const baseUrl = normalizeServerUrl(state.settings.serverUrl);
    feedback.textContent = 'Saving verified resume…';
    const requestPayload = {
      token,
      sessionKey: state.sessionKey,
      ...(confirmable.length >= 2 && chosen.length < confirmable.length ? { selectedOperationIds: chosen } : {}),
    };
    try {
      const response = await fetch(`${baseUrl}/api/chat/confirm-edit`, {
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
      await applyDraftResult(data.result, baseUrl, {
        mySessionToken,
        intent: data.result.intent || 'edit',
        existingMessage: msg,
        remainingConfirmToken: data.remainingConfirmToken || '',
        remainingOverflowEditable: Boolean(data.remainingOverflowEditable),
        remainingShortenTargets: data.remainingShortenTargets || [],
      });
    } catch (error) {
      feedback.textContent = error?.message || 'Could not apply the edit. Try again.';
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
    latestBtn.textContent = 'Re-preview on latest';
    latestBtn.addEventListener('click', async () => {
      await runPreviewConfirm(msg, { repreviewOnLatest: true, feedback });
    });
    feedback.textContent = 'The resume changed since this preview. Your candidate wording is kept — re-preview on the latest version.';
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
    applied: 'Applied',
    rejected: 'Not applied',
    needs_clarification: 'Needs clarification',
    needs_confirm: 'Ready to apply',
    discarded: 'Discarded',
  };
  const confirmableCount = outcomes.filter((o) => o && o.status === 'needs_confirm' && o.operationId).length;
  const showCheckboxes = Boolean(msg.confirmToken && !msg.overflowEditable && confirmableCount >= 2);
  const list = document.createElement('ul');
  list.className = 'msg-edit-outcomes';
  list.setAttribute('aria-label', 'Edit outcomes');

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
      checkbox.setAttribute('aria-label', `Select change for ${outcome.target || 'Resume'}`);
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
      editBtn.textContent = 'Edit';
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
      const prefix = outcome.operation === 'delete_bullet' ? 'Remove: ' : outcome.originalText ? 'Current: ' : 'Source: ';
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
      textarea.setAttribute('aria-label', `Edit wording for ${outcome.target || 'Resume'}`);
      textarea.addEventListener('input', () => updateWordingDraft(msg, outcome, textarea.value));
      const inlineActions = document.createElement('div');
      inlineActions.className = 'msg-edit-inline-actions';
      const repreviewBtn = document.createElement('button');
      repreviewBtn.type = 'button';
      repreviewBtn.className = 'btn btn-secondary btn-xs';
      repreviewBtn.textContent = 'Re-preview';
      repreviewBtn.disabled = Boolean(msg.reviewUnavailable || msg.versionConflict);
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost btn-xs';
      cancelBtn.textContent = 'Cancel';
      const inlineStatus = document.createElement('p');
      inlineStatus.setAttribute('role', 'status');

      repreviewBtn.addEventListener('click', async () => {
        const nextText = textarea.value.trim();
        if (!nextText) {
          inlineStatus.textContent = 'Enter wording before re-previewing.';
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
    if (overflow) badge.textContent = 'Page limit';
    else if (msg.intent === 'qa') badge.textContent = 'Q&A';
    else if (msg.intent === 'confirm') badge.textContent = 'Review edit';
    else if (msg.intent === 'discarded') badge.textContent = 'Discarded';
    else if (msg.intent === 'clarify') badge.textContent = 'Needs clarification';
    else if (msg.intent === 'edit') badge.textContent = `Updated v${msg.result?.activeVersion || 1}`;
    else if (msg.intent === 'generate') badge.textContent = `Generated v${msg.result?.activeVersion || 1}`;
    else if (msg.intent === 'error') {
      badge.textContent = msg.errorCode === 'RESUME_EDITS_REJECTED' ? 'Edit not applied' : 'Error';
    }

    header.append(label, badge);
    wrap.append(header);
  }

  if (msg.text || overflow) {
    const body = document.createElement('div');
    body.className = 'msg-body';
    if (overflow) body.textContent = 'This change needs more room to fit on one page.';
    else renderFormattedText(body, msg.text);
    wrap.append(body);
  }
  if (overflow) appendFitRetry(wrap, msg);
  const detailOutcomes = overflow ? outcomes.filter((item) => item?.kind !== 'layout') : outcomes;
  const report = savedEdit && (outcomes.length || msg.missingKeywords?.length || msg.impactGaps?.length)
    ? appendMessageDetails(wrap, msg, 'Edit details')
    : wrap;
  let outcomeContainer = overflow && (msg.confirmToken || detailOutcomes.length)
    ? appendMessageDetails(wrap, msg, msg.confirmToken ? 'Adjust wording manually' : 'Edit details')
    : report;
  if (msg.confirmToken) {
    const controls = document.createElement('fieldset');
    controls.className = 'msg-review-controls';
    controls.setAttribute('aria-label', 'Review proposed changes');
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
    gaps.textContent = `Gaps (not on master): ${msg.missingKeywords.slice(0, 8).join(', ')}`;
    report.append(gaps);
  }

  if (!overflow && Array.isArray(msg.impactGaps) && msg.impactGaps.length > 0) {
    const impact = document.createElement('p');
    impact.className = 'msg-impact';
    const categories = msg.impactGaps.slice(0, 3).join(', ').replace(/, ([^,]*)$/, ' or $1');
    impact.textContent =
      `The top matching experiences are included. If you have evidence of ${categories} in any of them, ` +
      'let me know and I’ll update the bullets or replace a less-relevant bullet.';
    report.append(impact);
  }

  if (msg.intent === 'error' && (msg.reconnect || (msg.versionConflict && msg.retryAction))) {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-secondary btn-xs';
    retryBtn.textContent = msg.versionConflict && !msg.reconnect
      ? 'Retry on latest'
      : msg.retryAction ? 'Reconnect & Retry' : 'Reconnect';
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
    previewBtn.textContent = `Preview v${messageVersion}`;
    previewBtn.addEventListener('click', async () => {
      const currentDraft = sameDraftIdentity(state.lastResult, msg.result);
      if (!currentDraft || compareDraftRevisions(msg.result, state.lastResult) > 0) {
        state.lastResult = msg.result;
        state.resumeId = msg.result.resumeId || '';
        if (!currentDraft) state.resumeServerUrl = normalizeServerUrl(state.settings.serverUrl);
      }
      state.viewingVersion = messageVersion;
      renderActiveDraftStrip();
      if (state.inlineResumeOpen) void renderInlineResumePreview();
      await openPreviewFromGesture();
    });

    actions.append(previewBtn);
    if (messagePdf) {
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-ghost btn-xs';
      saveBtn.textContent = 'Save PDF';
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

function setBusy(busy) {
  const restriction = editorRestriction();
  els.btnGenerate.disabled = busy || Boolean(restriction);
  els.btnSend.hidden = busy;
  els.btnSend.disabled = Boolean(restriction);
  els.chatInput.readOnly = Boolean(restriction);
  els.btnStop.hidden = !busy;
  els.btnRestoreRevision.disabled = busy;
  els.btnClearChat.disabled = busy;
  for (const button of els.revisionBar.querySelectorAll('button')) button.disabled = busy;
  for (const button of els.chatMessages.querySelectorAll('.msg-edit-choices button')) button.disabled = busy || Boolean(restriction);
  for (const msg of state.messages) {
    if (msg.confirmToken) syncReviewControls(msg);
  }
  els.editorContextNote.textContent = restriction;
  els.editorContextNote.hidden = !restriction;
}

async function triggerSaveAsDialog(url, filename) {
  const resp = await chrome.runtime.sendMessage({
    type: 'SAVE_PDF_AS',
    url,
    filename,
  });
  if (!resp?.ok) {
    showToast(`Save As failed: ${resp?.error || 'Unknown error'}`, 'error');
    return false;
  }
  return true;
}

async function savePdfToSelectedFolder(downloadUrl, filename, { interactive = false } = {}) {
  if (!state.folder?.handle) return { saved: false, reason: 'no-folder' };

  if (interactive) {
    const perm = await requestFolderPermission(state.folder.handle);
    state.folder.permission = perm;
    renderFolderState();
    if (perm !== 'granted') return { saved: false, reason: 'denied' };
  } else if (state.folder.permission !== 'granted') {
    return { saved: false, reason: 'permission-needed' };
  }

  const res = await fetch(downloadUrl, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buffer = await res.arrayBuffer();
  await writePdfToFolder(state.folder.handle, filename, buffer);
  return { saved: true, folderName: state.folder.name };
}

async function saveCurrentPdf(result = state.lastResult, version = state.viewingVersion) {
  const url = getCurrentPreviewUrl(result, version);
  if (!url) return;

  if (state.folder?.handle) {
    try {
      const folderRes = await savePdfToSelectedFolder(url, result.pdfFilename, { interactive: true });
      if (folderRes.saved) {
        showToast(`Saved ${result.pdfFilename} to "${folderRes.folderName}".`, 'success');
      }
    } catch (err) {
      showToast(`Folder save failed: ${err.message}`, 'error');
    }
  }
  await triggerSaveAsDialog(url, result.pdfFilename);
}

async function openPreviewFromGesture() {
  if (!chrome.runtime?.id) {
    showToast('Extension reloaded — close and reopen the side panel.', 'error');
    return;
  }
  if (!state.lastResult) {
    showToast('Generate a resume or load one from Resumes first.', 'info');
    return;
  }
  const { pdf, tex } = draftViewAssets(state.lastResult, state.viewingVersion);
  if (!pdf && !tex) return;
  try {
    const res = await publishPreviewSession({
      result: state.lastResult,
      viewingVersion: state.viewingVersion,
      status: 'ready',
      openWindow: true,
      focusWindow: true,
    });
    if (!res?.ok) {
      showToast(`Could not open preview window: ${res?.error || 'Unknown error'}`, 'error');
    }
  } catch (err) {
    const msg = String(err?.message || err);
    showToast(
      msg.includes('Extension context invalidated')
        ? 'Extension reloaded — close and reopen the side panel.'
        : `Could not open preview window: ${msg}`,
      'error',
    );
  }
}

async function ensureServerAwake(baseUrl, progressHandle) {
  if (state.health || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) return;
  progressHandle.update(8, 'Waking local companion server…');
  const wakeRes = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' });
  if (wakeRes?.ok) {
    await checkServerHealth({ allowAutoWake: false });
  }
}

async function streamEndpoint({ endpoint, requestBody, initialStatus, notifyPopup = false, retryAction = null }) {
  const mySessionToken = state.sessionToken;
  const baseUrl = normalizeServerUrl(state.settings.serverUrl);
  const payload = state.resumeId ? { ...requestBody, resumeId: state.resumeId } : requestBody;
  const progressHandle = appendStreamingPlaceholder(initialStatus);
  const abortController = new AbortController();
  let reconnect = false;
  const handleTransportFailure = (error) => {
    abortController.signal.throwIfAborted();
    if (!(error instanceof TypeError)) throw error;
    reconnect = true;
    throw new Error('Connection to the companion failed. Check its URL and make sure it is running.');
  };
  state.activeAbortController = abortController;
  setBusy(true);
  void persistActiveSession();

  try {
    if (notifyPopup && state.lastResult) {
      await publishPreviewSession({
        status: 'regenerating',
        progress: 15,
        statusMessage: initialStatus,
      });
    }
    await ensureServerAwake(baseUrl, progressHandle);
    if (state.sessionToken !== mySessionToken) return;

    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: abortController.signal,
    }).catch(handleTransportFailure);

    if (state.sessionToken !== mySessionToken) return;

    if (!response.ok || !response.body) {
      let detail = `HTTP ${response.status}`;
      try {
        const errJson = await response.json();
        if (errJson.error) detail = errJson.error;
      } catch {
        // ignore
      }
      throw new Error(detail);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let donePayload = null;
    let chatPayload = null;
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

    if (streamError) {
      const err = new Error(streamError.message || 'Request failed');
      err.code = streamError.code;
      err.editOutcomes = streamError.editOutcomes;
      throw err;
    }

    progressHandle.remove();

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
      throw new Error('Server stream closed without returning a result.');
    }

    const intent = donePayload.intent || (endpoint === '/api/tailor' ? 'generate' : 'edit');
    await applyDraftResult(donePayload, baseUrl, { mySessionToken, intent });
  } catch (err) {
    progressHandle.remove();
    if (state.sessionToken !== mySessionToken) return;
    if (notifyPopup && state.lastResult) {
      await publishPreviewSession({ status: 'ready', progress: 100, statusMessage: '' });
    }
    if (err.name === 'AbortError') {
      showToast('Cancelled.', 'info');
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
      if (versionConflict) {
        state.activeAbortController = null;
        await refreshActiveResume();
      } else if (err.code === 'AUTH_REQUIRED') {
        await checkServerHealth({ allowAutoWake: false });
      }
    }
  } finally {
    if (state.sessionToken === mySessionToken) {
      state.activeAbortController = null;
      setBusy(false);
      if (!state.browsingResumes && !await consumePendingSelection()) void checkActiveJobTab();
    }
  }
}

async function handleOneClickGenerate() {
  if (state.activeAbortController || editorRestriction()) return;
  const jd = els.jdTextarea.value.trim();
  if (jd.length < 30) {
    els.jobEditor.hidden = false;
    els.btnToggleJobEdit.setAttribute('aria-expanded', 'true');
    els.jdTextarea.focus();
    showToast('Open a job posting tab and refresh, or paste the job description.', 'error');
    return;
  }

  state.messages.push({
    role: 'user',
    text: `Generate tailored resume for ${els.companyInput.value.trim() || 'this job'}${els.jobTitleInput.value.trim() ? ` — ${els.jobTitleInput.value.trim()}` : ''}`,
  });
  renderChatThread();

  await streamEndpoint({
    endpoint: '/api/tailor',
    initialStatus: `Tailoring resume with ${getActiveAgentDisplayName()}…`,
    notifyPopup: Boolean(draftViewAssets(state.lastResult, state.viewingVersion).pdf),
    retryAction: { type: 'generate' },
    requestBody: {
      sessionKey: state.sessionKey,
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
    },
  });
}

async function handleChatSubmit(event, retry = null) {
  event.preventDefault();
  if (state.activeAbortController || editorRestriction()) return;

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
  if (!text) return;
  const retryIndex = retry?.messageId
    ? state.messages.findIndex(({ role, id }) => role === 'user' && id === retry.messageId) : -1;
  const messageId = retryIndex >= 0 ? retry.messageId : crypto.randomUUID();
  const baseVersion = retry?.baseVersion ?? (state.lastResult ? Number(activeDraftVersion(state.lastResult)) : undefined);

  const priorHistory = (retryIndex >= 0 ? state.messages.slice(0, retryIndex) : state.messages)
    .filter((m) => m.intent !== 'error')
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
    initialStatus: `Thinking with ${getActiveAgentDisplayName()}…`,
    notifyPopup: Boolean(draftViewAssets(state.lastResult, state.viewingVersion).pdf),
    retryAction: { type: 'chat', text, messageId, baseVersion },
    requestBody: {
      editProtocol: 1,
      sessionKey: state.sessionKey,
      messageId,
      message: text,
      history: priorHistory,
      folderSlug: state.lastResult?.folderSlug || '',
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
  };
}

function setEditorVisible(visible) {
  state.browsingResumes = !visible;
  els.editorJobStrip.hidden = !visible;
  els.editorChat.hidden = !visible;
  if (!visible) {
    clearInlineResumePreview();
    state.navCheckSeq += 1;
    clearTimeout(state.navDebounceTimer);
    clearTimeout(state.navRetryTimer);
  } else {
    void renderInlineResumePreview();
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
  };
  await replaceEditorSession(job, { keepOutgoing: false });
}

async function replaceEditorSession(session, { keepOutgoing = true } = {}) {
  if (keepOutgoing) void persistActiveSession();
  resetSession();
  restoreSavedSessionIntoState(session);
  const token = state.sessionToken;
  await persistActiveSession();
  if (state.sessionToken === token) {
    await publishPreviewSession({
      status: state.lastResult ? 'ready' : 'idle',
      progress: state.lastResult ? 100 : 0,
      sameWindowOnly: true,
      bumpNonce: true,
    }).catch(() => {});
    if (!state.initializing) void refreshActiveResume();
  }
}

async function activateResume(result) {
  if (!result?.resumeId || !['master', 'draft'].includes(result.kind) || (result.kind === 'draft' && !result.draft)) {
    throw new Error('The companion could not open the selected resume.');
  }
  const activeTab = await getActiveTab().catch(() => null);
  const archiveTabUrl = isTrackableWebUrl(activeTab?.url) ? normalizeJobUrl(activeTab.url) : '';
  if (result.kind === 'draft') {
    const version = result.viewingVersion || result.draft.viewingVersion || activeDraftVersion(result.draft);
    const details = { ...result.draft, resumeId: result.resumeId, retrievedVersion: version };
    await replaceEditorSession({
      resumeId: result.resumeId,
      resumeServerUrl: normalizeServerUrl(state.settings.serverUrl),
      archiveTabUrl,
      jobSessionUrl: '',
      inlineResumeOpen: true,
      sessionUrl: normalizeJobUrl(details.sourceUrl || '') || `resume:${result.resumeId}`,
      lastResult: details,
      viewingVersion: version,
      messages: [{
        role: 'assistant', intent: 'qa', result: details,
        text: `Loaded \`${details.pdfFilename}\` (v${version}).`,
        missingKeywords: details.missingKeywords || [],
        impactGaps: details.impactGaps || [],
      }],
    });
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
      resumeId: result.resumeId,
      archiveTabUrl,
    });
    showToast(`Loaded ${result.name || result.masterFilename || 'master resume'}.`, 'success');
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

async function consumePendingSelection() {
  if (els.experiencesDialog.open) return false;
  try {
    const ownKey = pendingSelectionKey(state.hostWindowId);
    const stored = await chrome.storage.session.get([ownKey, 'pendingSelection']);
    const key = stored[ownKey] ? ownKey : 'pendingSelection';
    const pendingSelection = stored[key];
    if (pendingSelection?.text && (pendingSelection.windowId == null || pendingSelection.windowId === state.hostWindowId)) {
      if (state.activeAbortController) return false;
      const seq = ++state.navCheckSeq;
      const nextUrl = pendingSelection.url || '';
      const nextNorm = normalizeJobUrl(nextUrl);
      const token = state.sessionToken;
      const isCurrent = () => state.sessionToken === token && state.navCheckSeq === seq &&
        !state.activeAbortController && !els.experiencesDialog.open;
      const capture = {
        sessionUrl: nextNorm,
        jobSessionUrl: nextNorm,
        jobDescription: pendingSelection.text,
        sourceUrl: nextUrl,
        pageTitle: pendingSelection.pageTitle || '',
        jobDescriptionManual: true,
      };
      if (nextNorm && nextNorm !== state.jobSessionUrl) {
        const saved = await readJobSession(nextNorm).catch(() => null);
        if (!isCurrent()) return false;
        await chrome.storage.session.remove(key);
        if (!isCurrent()) return false;
        await replaceEditorSession({ ...saved, ...capture });
      } else {
        await chrome.storage.session.remove(key);
        if (!isCurrent()) return false;
        els.jdTextarea.value = capture.jobDescription;
        state.sourceUrl = capture.sourceUrl;
        state.pageTitle = capture.pageTitle;
        state.jobDescriptionManual = true;
        updateJobDisplay();
        await persistActiveSession();
      }
      showToast('Loaded highlighted job description.', 'success');
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

async function extractTabFields(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/extract-jd.js'],
  });
  return results?.[0]?.result || null;
}

async function getActiveTab() {
  const where = state.hostWindowId === null ? { currentWindow: true } : { windowId: state.hostWindowId };
  const [tab] = await chrome.tabs.query({ active: true, ...where });
  return tab;
}

async function showJobSession(extracted, tab, { saved, isCurrent = () => true, remember = true } = {}) {
  const rawUrl = extracted?.url || tab?.url || '';
  const jobUrl = remember ? normalizeJobUrl(rawUrl) : '';
  const stored = saved === undefined ? await readJobSession(jobUrl).catch(() => null) : saved;
  if (!isCurrent() || state.activeAbortController) return false;
  const job = { sourceUrl: rawUrl, pageTitle: extracted?.pageTitle || tab?.title || '' };
  if (jobUrl && state.jobSessionUrl === jobUrl) {
    state.sourceUrl = job.sourceUrl;
    state.pageTitle = job.pageTitle;
    if (!state.companyManual && !state.lastResult && extracted?.company) els.companyInput.value = extracted.company;
    if (!state.jobTitleManual && !state.lastResult && extracted?.jobTitle) els.jobTitleInput.value = extracted.jobTitle;
    if (!state.jobDescriptionManual && extracted?.jobDescription) els.jdTextarea.value = extracted.jobDescription;
    updateJobDisplay();
    await persistActiveSession();
    void refreshActiveResume();
  } else {
    await replaceEditorSession({
      company: extracted?.company || '',
      jobTitle: extracted?.jobTitle || '',
      jobDescription: extracted?.jobDescription || '',
      ...stored,
      ...job,
      sessionUrl: jobUrl,
      jobSessionUrl: jobUrl,
    }, { keepOutgoing: !state.initializing });
    if (!stored) triggerServerWarmup();
  }
  return true;
}

async function extractFromActiveTab() {
  if (state.activeAbortController) {
    showToast('The current resume request is still running.', 'info');
    return;
  }
  const seq = ++state.navCheckSeq;
  try {
    const tab = await getActiveTab();
    if (!tab?.id || !isTrackableWebUrl(tab.url)) {
      showToast('Switch to a job posting tab first, then click Refresh.', 'info');
      updateJobDisplay();
      return;
    }

    const extracted = await extractTabFields(tab.id);
    if (!extracted) {
      showToast('Could not extract job details from this page.', 'error');
      return;
    }

    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    const isCurrent = () => seq === state.navCheckSeq && fresh?.active &&
      normalizeJobUrl(fresh.url) === normalizeJobUrl(extracted.url || tab.url);
    if (!await showJobSession(extracted, tab, { isCurrent })) return;

    showToast('Job details refreshed.', 'success');
  } catch (err) {
    showToast(`Could not read tab: ${err.message}`, 'error');
  }
}

async function checkTabForNewJobPage(tabId, seq, { allowRetry = false } = {}) {
  const isCurrent = () => seq === state.navCheckSeq && !state.browsingResumes && !els.experiencesDialog.open &&
    !state.initializing && !state.activeAbortController;
  if (!isCurrent()) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.active) return;
    if (state.hostWindowId !== null && tab.windowId !== state.hostWindowId) return;
    if (!isTrackableWebUrl(tab.url)) return;

    const nextNorm = normalizeJobUrl(tab.url);
    if (!nextNorm || nextNorm === state.jobSessionUrl || nextNorm === state.archiveTabUrl) return;

    const saved = await readJobSession(nextNorm).catch(() => null);
    if (!isCurrent()) return;
    const extracted = saved ? null : await extractTabFields(tabId);

    // Re-verify tab didn't navigate away while extract-jd.js ran
    const freshTab = await chrome.tabs.get(tabId).catch(() => null);
    if (!isCurrent() || !freshTab?.active || normalizeJobUrl(freshTab.url) !== nextNorm) return;
    if (extracted?.url && normalizeJobUrl(extracted.url) !== nextNorm) return;

    if (!saved && !extracted?.isJobPage) {
      if (extracted?.pendingSpaLoad && allowRetry) {
        clearTimeout(state.navRetryTimer);
        state.navRetryTimer = setTimeout(() => {
          checkTabForNewJobPage(tabId, seq);
        }, 750);
      }
      return;
    }

    await showJobSession(extracted, freshTab, { saved, isCurrent });
  } catch {
    // Tab closed, restricted, or navigation mid-flight — ignore safely
  }
}

function scheduleAutoPageCheck(tabId, { delayMs = 200, allowRetry = false } = {}) {
  if (state.browsingResumes || typeof tabId !== 'number') return;
  clearTimeout(state.navDebounceTimer);
  clearTimeout(state.navRetryTimer);
  const seq = ++state.navCheckSeq;
  state.navDebounceTimer = setTimeout(() => {
    checkTabForNewJobPage(tabId, seq, { allowRetry });
  }, delayMs);
}

async function checkActiveJobTab() {
  const tab = await getActiveTab().catch(() => null);
  if (tab) scheduleAutoPageCheck(tab.id, { allowRetry: true });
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
    showToast(`Save folder set to "${state.folder.name}".`, 'success');
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast(`Could not pick folder: ${err.message}`, 'error');
    }
  }
}

function wireEvents() {
  installClosedByFallback();
  wireExperienceLibrary({
    getServerUrl: () => normalizeServerUrl(state.settings.serverUrl),
    getResumeScope: () => ({
      resumeId: state.resumeId,
      master: state.lastResult?.masterUsed,
      draftLabel: [state.lastResult?.companyName, state.lastResult?.jobTitle].filter(Boolean).join(' · '),
    }),
    getAgentSettings: () => backendRequestSettings(),
    composer: els.chatInput,
    onClose: async () => {
      if (!state.browsingResumes && !await consumePendingSelection()) void checkActiveJobTab();
    },
  });
  wireResumeLibrary({
    getServerUrl: () => normalizeServerUrl(state.settings.serverUrl),
    activate: activateResume,
    setEditorVisible,
    onDeleted: handleDeletedResume,
  });

  els.btnStatusDot.addEventListener('click', async () => {
    await reconnectLocalClients();
  });
  els.btnReconnect.addEventListener('click', async () => {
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
      showToast(`Could not open job post: ${err?.message || 'Unknown error'}`, 'error');
    }
  });

  els.btnExtractTab.addEventListener('click', async () => {
    await extractFromActiveTab();
  });

  els.btnToggleJobEdit.addEventListener('click', () => {
    const opening = els.jobEditor.hidden;
    els.jobEditor.hidden = !opening;
    els.btnToggleJobEdit.setAttribute('aria-expanded', String(opening));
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
    updateJobDisplay();
    void persistActiveSession();
  });

  els.btnGenerate.addEventListener('click', handleOneClickGenerate);
  els.btnOpenPreview.addEventListener('click', openPreviewFromGesture);
  els.btnCloseInlinePreview.addEventListener('click', async () => {
    state.inlineResumeOpen = false;
    clearInlineResumePreview();
    els.chatInput.focus();
    await persistActiveSession();
  });
  els.btnSavePdf.addEventListener('click', async () => {
    await saveCurrentPdf();
  });

  els.btnRestoreRevision.addEventListener('click', async () => {
    if (state.activeAbortController || !canRestoreViewingRevision()) return;
    const baseUrl = currentResumeServerUrl();
    const { lastResult: targetDraft, sessionToken: token } = state;
    try {
      const res = await fetch(
        `${baseUrl}${draftRestorePath(targetDraft, state.viewingVersion)}`,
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
      renderActiveDraftStrip();
      if (state.inlineResumeOpen) void renderInlineResumePreview();
      await persistActiveSession();
      if (state.sessionToken !== token) return;
      await publishPreviewSession({
        result: restored,
        viewingVersion: restored.activeVersion,
        status: 'ready',
        bumpNonce: true,
      });
      showToast(`Restored v${restored.activeVersion} as active draft.`, 'success');
    } catch (err) {
      if (state.sessionToken === token) showToast(`Restore failed: ${err.message}`, 'error');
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
    state.activeAbortController?.abort();
  });

  els.btnPickFolderInline.addEventListener('click', handlePickFolder);
  els.btnPickFolder.addEventListener('click', handlePickFolder);
  els.btnClearFolder.addEventListener('click', async () => {
    state.folderSeq += 1;
    await clearSavedFolder();
    state.folder = null;
    renderFolderState();
    showToast('Cleared direct save folder.', 'info');
  });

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
        ? 'Chat cleared. Your resume draft is intact. Undo available.'
        : 'Chat cleared. Undo available.',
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
  const openSettings = () => {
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
    els.localApiKey.value = connectionBaselines.local.apiKey;
    apiModelPicker.setValue(modelDrafts[editingBackend]);
    renderModelOptionsForAgent(els.agentSelect.value || 'antigravity', state.settings.model, state.settings.effort);
    initialQuickSettings = readQuickSettings();
    els.settingsDialog.showModal();
    void refreshLocalModels();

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
    void refreshLocalModels();
  });
  els.btnRefreshLocalModels.addEventListener('click', refreshLocalModels);
  for (const field of [els.localApiBaseUrl, els.localApiKey]) {
    field.addEventListener('input', () => {
      els.localApiBaseUrl.setCustomValidity('');
      cancelLocalModelRefresh();
      renderApiModelOptions();
      resetConnectionTest();
    });
  }
  els.modelSelect.addEventListener('change', () => {
    updateEffortOptionsForSelection(els.settingEffort.value || state.settings.effort || 'low');
  });

  els.btnOpenSettings.addEventListener('click', openSettings);
  els.btnModelInline.addEventListener('click', openSettings);
  els.settingsDialog.addEventListener('input', (event) => {
    if ([els.agentSelect, els.modelSelect, els.apiModelSelect, els.apiModelInput, els.settingEffort].includes(event.target)) {
      resetConnectionTest();
    }
  });
  els.btnTestConnection.addEventListener('click', async () => {
    const { backend, agentId, model, customModel, effort } = readQuickSettings();
    if (backend === 'local' && !validateLocalApiUrl()) return;
    const { apiProvider, apiKey, apiBaseUrl } = backend === 'local'
      ? localConnectionDraft() : getHostedApiSettings(state.settings);
    resetConnectionTest();
    const request = new AbortController();
    connectionRequest = request;
    els.btnTestConnection.disabled = true;
    setConnectionTestStatus('Testing the selected connection…');
    try {
      await testAgentConnection({
        serverUrl: state.settings.serverUrl, agentId, model: agentId === 'api' ? customModel : model, effort,
        ...(agentId === 'api' ? { apiProvider, apiKey, apiBaseUrl } : {}),
        signal: request.signal,
      });
      if (connectionRequest === request) setConnectionTestStatus('Connection successful.');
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
      showToast('Could not open Advanced settings.', 'error');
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
        showToast('Connection settings changed in another tab. Reopen Settings to review them.', 'info');
      } else {
        showToast('Settings saved.', 'success');
      }
    } catch {
      showToast('Could not save settings.', 'error');
    }
  });

  els.toastDismiss.addEventListener('click', () => hideToast(true));

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.settings) {
      const previous = state.settings;
      state.settings = settingsWithDefaults(changes.settings.newValue);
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
          }
        }
        if (previous.serverUrl !== state.settings.serverUrl ||
            (editingBackend === 'api' && (hostedSourceChanged || previousHosted.apiKey !== hosted.apiKey))) {
          resetConnectionTest();
          if (editingBackend === 'local') void refreshLocalModels();
        }
      }
      renderComposerPills();
      if (['serverUrl', 'agentId', 'apiProvider', 'apiKey', 'apiBaseUrl', 'setupComplete']
        .some((key) => previous[key] !== state.settings[key])) {
        checkServerHealth().then((ready) => {
          if (ready) triggerServerWarmup();
        }).catch(() => {});
      } else if (['model', 'effort'].some((key) => previous[key] !== state.settings[key])) {
        triggerServerWarmup();
      }
      return;
    }

    if (areaName !== 'session') return;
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
    if (state.inlineResumeOpen) void renderInlineResumePreview();
    void persistActiveSession();
  });

  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (state.hostWindowId !== null && activeInfo.windowId !== state.hostWindowId) return;
    scheduleAutoPageCheck(activeInfo.tabId, { delayMs: 150, allowRetry: true });
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!tab?.active) return;
    if (state.hostWindowId !== null && tab.windowId !== state.hostWindowId) return;
    if (!isTrackableWebUrl(tab.url)) return;

    if (changeInfo.url) {
      const delay = tab.status === 'complete' ? 550 : 900;
      scheduleAutoPageCheck(tabId, { delayMs: delay, allowRetry: true });
    } else if (changeInfo.status === 'complete') {
      scheduleAutoPageCheck(tabId, { delayMs: 250, allowRetry: true });
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'CONTEXT_MENU_CAPTURED' && !state.browsingResumes && !els.experiencesDialog.open &&
        (message.windowId == null || message.windowId === state.hostWindowId)) {
      (async () => {
        const loaded = await consumePendingSelection();
        if (!loaded && !message.hasSelection) await extractFromActiveTab();
      })();
    }
  });
}

function restoreSavedSessionIntoState(savedSession) {
  if (savedSession.sessionKey) {
    state.sessionKey = savedSession.sessionKey;
  }
  if (savedSession.previewOwnerId) state.previewOwnerId = savedSession.previewOwnerId;
  state.lastResult = savedSession.lastResult || null;
  state.resumeId = savedSession.resumeId || savedSession.lastResult?.resumeId || '';
  state.resumeServerUrl = state.lastResult ? normalizeServerUrl(savedSession.resumeServerUrl || state.settings.serverUrl) : '';
  state.archiveTabUrl = savedSession.archiveTabUrl || '';
  state.inlineResumeOpen = savedSession.inlineResumeOpen === true;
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
  renderChatThread();
  if (state.inlineResumeOpen) void renderInlineResumePreview();
  if (state.resumeId && state.health && !state.health.masters?.length) applyHealthResponse(state.health);
}

async function initializeEditorSession(tab) {
  const tabUrl = isTrackableWebUrl(tab?.url) ? normalizeJobUrl(tab.url) : '';
  const [windowSession, jobSession, { previewSession }, { lastPreviewSession }] = await Promise.all([
    readWindowSession(state.hostWindowId),
    readJobSession(tabUrl),
    chrome.storage.session.get('previewSession'),
    chrome.storage.local.get('lastPreviewSession'),
  ]);
  const fallback = previewSession?.result ? previewSession : lastPreviewSession;
  const fallbackUrl = normalizeJobUrl(fallback?.result?.sourceUrl);
  const canUsePreview = fallback?.result && normalizeServerUrl(fallback.serverUrl) === currentResumeServerUrl() &&
    (fallback.ownerWindowId === state.hostWindowId ||
    (tabUrl && fallbackUrl === tabUrl) || (fallback.ownerWindowId == null && !tabUrl));
  const saved = windowSession || (canUsePreview ? {
    lastResult: fallback.result,
    resumeServerUrl: fallback.serverUrl,
    ...(fallback.ownerWindowId === state.hostWindowId && { previewOwnerId: fallback.ownerSessionKey }),
    sessionUrl: fallbackUrl,
    viewingVersion: fallback.viewingVersion,
  } : null);
  if (saved?.archiveTabUrl && saved.archiveTabUrl === tabUrl) {
    restoreSavedSessionIntoState(saved);
    return;
  }

  if (jobSession) {
    await showJobSession(null, tab, { saved: jobSession });
    return;
  }

  const savedUrl = normalizeJobUrl(saved?.sessionUrl || saved?.lastResult?.sourceUrl);
  const extracted = tabUrl && tab.id ? await extractTabFields(tab.id).catch(() => null) : null;
  if (extracted?.isJobPage && normalizeJobUrl(extracted.url || tab.url) === tabUrl) {
    if (saved && tabUrl !== savedUrl && saved.jobSessionUrl === undefined && !saved.archiveTabUrl && isTrackableWebUrl(savedUrl)) {
      await writeSidebarSession(state.hostWindowId, { ...saved, jobSessionUrl: savedUrl }).catch(() => {});
    }
    await showJobSession(extracted, tab, { saved: tabUrl === savedUrl ? saved : null });
  } else if (saved) {
    restoreSavedSessionIntoState(saved);
    await persistActiveSession();
  } else if (extracted) {
    await showJobSession(extracted, tab, { remember: false, saved: null });
  }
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
  wireEvents();

  const healthPromise = checkServerHealth().then(() => triggerServerWarmup());
  try {
    await initializeEditorSession(tab);
    await consumePendingSelection();
  } finally {
    state.initializing = false;
    void refreshActiveResume();
    void checkActiveJobTab();
  }
  await healthPromise;
}

init();

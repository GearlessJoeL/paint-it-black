import { getCliEffortOptions, getCliModelHint, getSavedApiModel } from '../sidepanel/model-options.js';
import {
  getHostedApiSettings,
  getLocalApiSettings,
  normalizeServerUrl,
  saveSettings,
  settingsWithDefaults,
} from '../settings-store.js';
import { discoverLocalModels } from '../local-models.js';
import { createApiModelPicker } from '../model-picker.js';
import { testAgentConnection } from '../agent-connection.js';
import { encodeResumeUpload, resumeUploadFormat } from '../resume-upload.js';
import { createOriginalPdfLinks, createTemplatePicker, requestImportPreview } from './template-picker.js';
import { describeBackendRoute, inferencePolicyFor, modelEndpointOrigin } from '../shared/backend-route.js';
import { wireJobBoardPermission } from '../shared/job-permissions.js';
import { companionFetch, pairCompanion, pairCompanionWithCode } from '../companion-client.js';
import { pdfTabUrl } from '../pdf-files.js';
import { MASTER_CHANGED_KEY, masterLabel, readMasterContext, showMasterChange } from '../shared/master-change.js';

const $ = (id) => document.getElementById(id);
const ids = [
  'page-title', 'page-intro', 'server-url', 'retry', 'connection-status', 'connection-detail',
  'install-help', 'manual-pairing', 'pairing-code', 'pair-with-code', 'archive-settings', 'archive-dir', 'btn-browse-archive', 'btn-reset-archive', 'archive-status',
  'agent', 'model', 'cli-model-field', 'backend-detail', 'backend-status', 'backend-disclosure',
  'local-only-option', 'local-only-inference',
  'api-options', 'api-provider', 'api-model', 'api-model-select', 'api-model-manual',
  'api-model-back', 'api-model-hint', 'api-key', 'api-key-hint', 'api-base-url',
  'api-base-url-label', 'api-base-url-hint', 'refresh-local-models', 'effort',
  'test-agent-connection', 'agent-connection-status', 'resume-file', 'sharing-notice',
  'resume-templates', 'template-name', 'template-locked',
  'import', 'progress', 'error', 'success', 'success-detail', 'review-pdf', 'resume-folder',
  'success-title', 'import-capabilities', 'activate-import', 'discard-import', 'resume-folder-hint',
  'done', 'setup-form', 'auto-save-as', 'setting-fast-mode', 'save-settings', 'save-status',
  'btn-ats-permission', 'ats-permission-status',
];
const els = Object.fromEntries(ids.map((id) => [id, $(id)]));
const templatePicker = createTemplatePicker({
  fieldset: els['resume-templates'],
  grid: $('template-grid'),
  name: els['template-name'],
  count: $('template-count'),
  baseLabel: $('base-template-label'),
  baseHint: $('base-template-hint'),
});
const originalPdf = createOriginalPdfLinks({
  container: $('original-pdf'),
  view: $('view-original-pdf'),
  save: $('save-original-pdf'),
});
const apiModelPicker = createApiModelPicker({
  select: els['api-model-select'],
  input: els['api-model'],
  manual: els['api-model-manual'],
  back: els['api-model-back'],
  defaultLabel: 'Provider default',
});

const state = {
  settings: {},
  health: null,
  ready: false,
  importing: false,
  saving: false,
  archiveDir: '',
  archiveCustom: false,
  archiveSaving: false,
  archivePicking: false,
  agentTestState: 'idle',
  localEndpointReachable: false,
  generation: 0,
  pendingImport: null,
};
const apiDrafts = new Map();
let apiDraftProvider = '';
let apiFormOrigin = '';
let localModelsRequest;
let agentTestRequest;
let backendChosen = false;
let backendSelectionSaved = false;

function serverUrl() {
  let url;
  try { url = new URL(els['server-url'].value.trim()); } catch { /* Use the message below. */ }
  if (
    url?.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash ||
    !['', '/'].includes(url.pathname)
  ) {
    throw new Error('Use the HTTP address of the companion on this computer, such as http://127.0.0.1:8787.');
  }
  return url.origin;
}

function validateApiBaseUrl() {
  const input = els['api-base-url'];
  input.setCustomValidity('');
  if (els.agent.value !== 'api') return true;
  const value = input.value.trim();
  if (!value) return true;
  let url;
  try { url = new URL(value); } catch { /* Show the message below. */ }
  const valid =
    url &&
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username && !url.password && !url.search && !url.hash;
  if (!valid) {
    input.setCustomValidity('Enter an HTTP or HTTPS URL without credentials, a query, or a fragment.');
  }
  return Boolean(valid);
}

function setSaveStatus(text = '', statusState = '') {
  els['save-status'].textContent = text;
  els['save-status'].dataset.state = statusState;
}

function setArchiveStatus(text = '', statusState = '') {
  els['archive-status'].textContent = text;
  els['archive-status'].dataset.state = statusState;
  if (statusState === 'error' && els['archive-settings']) {
    els['archive-settings'].open = true;
  }
}

async function refreshMaster(origin, { changed = false, imported = false } = {}) {
  const label = $('active-master');
  if (changed) {
    // Activation may leave every backend setting unchanged.
    await chrome.storage.session.set({ [MASTER_CHANGED_KEY]: { serverUrl: origin, id: crypto.randomUUID() } });
  }
  const context = await readMasterContext(origin);
  if (origin !== serverUrl()) return;
  label.hidden = !context.active;
  label.textContent = context.active ? `Active master · ${masterLabel(context.active)}` : '';
  if (imported && context.active && context.previous) {
    const choice = await showMasterChange(origin, context);
    if (choice === 'deleted') setSaveStatus('Previous master deleted. The updated master is active.', 'saved');
  }
}

function isArchiveDirty() {
  const value = els['archive-dir'].value.trim();
  return Boolean(state.health && value && value !== state.archiveDir);
}

function refreshArchiveControls() {
  const busy = state.importing || state.archiveSaving || state.archivePicking;
  els['btn-browse-archive'].disabled = busy || !state.health;
  els['btn-reset-archive'].hidden = !state.archiveCustom;
  els['btn-reset-archive'].disabled = busy || !state.health;
}

function errorMessage(message = '') {
  els.error.textContent = message;
  els.error.hidden = !message;
}

async function request(endpoint, options = {}, origin = serverUrl()) {
  const response = await companionFetch(origin, endpoint, options);
  const result = await response.json().catch(() => ({}));
  if (response.status === 404 && endpoint === '/api/setup/status') {
    throw new Error('The companion needs an update. Run Setup.command or bash scripts/setup.sh in the project folder, then reconnect.');
  }
  if (!response.ok) throw new Error(result.error || `The companion returned HTTP ${response.status}.`);
  return result;
}

function agentStatus() {
  return state.health?.agents?.find((entry) => entry.id === els.agent.value);
}

function readBackendChoices() {
  return {
    serverUrl: normalizeServerUrl(els['server-url'].value),
    agentId: els.agent.value,
    model: els.agent.value === 'api' ? '' : els.model.value,
    customModel: apiModelPicker.value,
    effort: els.effort.value,
    apiProvider: els['api-provider'].value,
    apiKey: els['api-key'].value.trim(),
    apiBaseUrl: els['api-base-url'].value.trim().replace(/\/+$/, ''),
    inferencePolicy: els['local-only-inference'].checked ? 'local-only' : '',
    autoSaveAs: els['auto-save-as'].checked,
    fastMode: els['setting-fast-mode'].checked,
  };
}

function savedDraftFromSettings(settings) {
  const normalized = settingsWithDefaults(settings);
  const isLocal = normalized.apiProvider === 'local';
  const apiConn = isLocal ? getLocalApiSettings(normalized) : getHostedApiSettings(normalized);
  return {
    serverUrl: normalizeServerUrl(normalized.serverUrl),
    agentId: normalized.agentId || 'antigravity',
    model: normalized.agentId === 'api' ? '' : normalized.model || '',
    customModel: apiConn.customModel || '',
    effort: normalized.effort ?? '',
    apiProvider: normalized.apiProvider || 'openai',
    apiKey: apiConn.apiKey || '',
    apiBaseUrl: (apiConn.apiBaseUrl || '').replace(/\/+$/, ''),
    inferencePolicy: normalized.inferencePolicy || '',
    autoSaveAs: Boolean(normalized.autoSaveAs),
    fastMode: Boolean(normalized.fastMode),
  };
}

function changedSettings() {
  if (!state.settings || !Object.keys(state.settings).length) return {};
  const saved = savedDraftFromSettings(state.settings);
  const draft = readBackendChoices();
  const patch = Object.fromEntries(
    Object.entries(draft).filter(([key, value]) => value !== saved[key]),
  );
  if ('apiProvider' in patch) {
    patch.apiKey = draft.apiKey;
    patch.apiBaseUrl = draft.apiBaseUrl;
    patch.customModel = draft.customModel;
  }
  return patch;
}

function refreshSaveButton({ preserveStatus = false } = {}) {
  const dirty = Object.keys(changedSettings()).length > 0 || isArchiveDirty();
  els['save-settings'].disabled = state.importing || state.saving || state.archiveSaving || state.archivePicking || !dirty;
  if (!preserveStatus) {
    if (dirty) setSaveStatus('Unsaved changes');
    else if (els['save-status'].dataset.state !== 'saved') setSaveStatus('');
  }
}

function applyPageHeading() {
  if (state.settings.setupComplete) {
    els['page-title'].textContent = 'Setup & settings';
    els['page-intro'].textContent =
      'Manage your local companion, AI backend credentials, resume file, and tailoring preferences.';
  } else {
    els['page-title'].textContent = 'Your resume, ready to tailor.';
    els['page-intro'].textContent =
      'First-time setup takes a minute. Everything stays local except the AI backend you choose.';
  }
}

function setBackendBadge(text, { ready = false, error = false } = {}) {
  const badge = els['backend-status'];
  badge.textContent = text;
  badge.dataset.ready = String(ready);
  badge.dataset.state = error ? 'error' : '';
}

function updateBackendStatusBadge() {
  if (state.agentTestState === 'testing') {
    setBackendBadge('Testing…');
    return;
  }
  if (state.agentTestState === 'ok') {
    setBackendBadge('Connected', { ready: true });
    return;
  }
  if (state.agentTestState === 'error') {
    setBackendBadge('Connection failed', { error: true });
    return;
  }
  if (!state.health) {
    setBackendBadge(els.retry.disabled ? 'Checking…' : 'Offline');
    return;
  }

  if (els.agent.value === 'api') {
    if (isLocalEndpoint()) {
      setBackendBadge(state.localEndpointReachable ? 'Connected' : 'Not connected', {
        ready: state.localEndpointReachable,
      });
      return;
    }
    const apiAgent = state.health.agents?.find((entry) => entry.id === 'api');
    const providerKey = els['api-provider'].value;
    const hasCredentials = Boolean(els['api-key'].value.trim() || apiAgent?.envKeys?.[providerKey]);
    setBackendBadge(hasCredentials ? 'Ready to test' : 'API key needed');
    return;
  }

  const agent = agentStatus();
  if (agent?.installed && agent?.authenticated) {
    setBackendBadge('Connected', { ready: true });
  } else if (agent?.installed) {
    setBackendBadge('Sign-in needed');
  } else {
    setBackendBadge('Not installed');
  }
}

function setAgentTestStatus(message, error = false) {
  const status = els['agent-connection-status'];
  status.textContent = message;
  status.dataset.state = error ? 'error' : '';
}

function resetAgentConnectionTest() {
  agentTestRequest?.abort();
  agentTestRequest = null;
  state.agentTestState = 'idle';
  els['test-agent-connection'].disabled = state.importing;
  setAgentTestStatus('');
  updateBackendStatusBadge();
}

async function runAgentConnectionTest() {
  if (state.importing || agentTestRequest) return;
  backendChosen = true;
  const controller = new AbortController();
  agentTestRequest = controller;
  state.agentTestState = 'testing';
  els['test-agent-connection'].disabled = true;
  setAgentTestStatus('Testing connection…');
  updateBackendStatusBadge();
  try {
    const validatedUrl = serverUrl();
    const selection = readBackendChoices();
    const { agentId, model, customModel, effort, apiProvider, apiKey, apiBaseUrl } = selection;
    const credentials = agentId === 'api' ? { apiProvider, apiKey, apiBaseUrl } : {};
    await testAgentConnection({
      serverUrl: validatedUrl,
      agentId,
      model: agentId === 'api' ? customModel : model,
      effort,
      ...credentials,
      inferencePolicy: inferencePolicyFor(selection),
      signal: controller.signal,
    });
    if (agentTestRequest === controller) {
      state.agentTestState = 'ok';
      setAgentTestStatus('Connection successful.');
      updateBackendStatusBadge();
    }
  } catch (error) {
    if (agentTestRequest === controller) {
      state.agentTestState = 'error';
      setAgentTestStatus(error.message, true);
      updateBackendStatusBadge();
    }
  } finally {
    if (agentTestRequest === controller) {
      agentTestRequest = null;
      els['test-agent-connection'].disabled = state.importing;
    }
  }
}

function isLocalEndpoint() {
  return els.agent.value === 'api' && els['api-provider'].value === 'local';
}

function cancelLocalModelRequest() {
  localModelsRequest?.abort();
  localModelsRequest = null;
}

function localModelHint(count) {
  if (count === 1) return 'One installed model found.';
  if (count > 1) return 'Choose an installed model or enter its model ID.';
  return 'The endpoint reported no models. Load one on your local server and refresh, or enter a model ID manually.';
}

async function refreshLocalModelList() {
  cancelLocalModelRequest();
  state.localEndpointReachable = false;
  if (!isLocalEndpoint()) return;
  const refresh = els['refresh-local-models'];
  const hint = els['api-model-hint'];
  refresh.disabled = !state.health || state.importing;
  apiModelPicker.setModels([], 'Select a model');
  if (!state.health) {
    hint.textContent = 'Connect the companion to load local models, or enter a model ID manually.';
    updateBackendStatusBadge();
    return;
  }
  if (state.importing) return;

  const controller = new AbortController();
  localModelsRequest = controller;
  refresh.disabled = true;
  hint.textContent = 'Loading models from your local endpoint…';
  updateBackendStatusBadge();
  try {
    const models = await discoverLocalModels({
      serverUrl: serverUrl(),
      baseUrl: els['api-base-url'].value.trim(),
      apiKey: els['api-key'].value.trim(),
      inferencePolicy: inferencePolicyFor(readBackendChoices()),
      signal: controller.signal,
    });
    if (localModelsRequest !== controller) return;
    state.localEndpointReachable = true;
    apiModelPicker.setModels(models, models.length === 1 ? 'Auto (only installed model)' : 'Select a model');
    hint.textContent = localModelHint(models.length);
  } catch (error) {
    if (localModelsRequest !== controller) return;
    state.localEndpointReachable = false;
    hint.textContent = `${error.message} You can still enter a model ID manually.`;
  } finally {
    if (localModelsRequest === controller) {
      localModelsRequest = null;
      refresh.disabled = state.importing;
      updateBackendStatusBadge();
    }
  }
}

function renderApiModels(isApi, provider, apiAgent) {
  const local = isLocalEndpoint();
  const providerKey = els['api-provider'].value;
  els['refresh-local-models'].hidden = !local;
  els['api-base-url-label'].textContent = local ? 'Local endpoint base URL (optional)' : 'API base URL (optional)';
  els['api-base-url'].placeholder = provider?.baseUrl || (local ? 'http://127.0.0.1:11434/v1' : 'Default provider endpoint');
  els['api-base-url-hint'].hidden = !local;
  els['api-key'].placeholder = local ? 'Optional local API key' : 'Your provider API key';

  if (local) {
    els['api-key-hint'].textContent = 'Enter a key only if your local endpoint requires one.';
    void refreshLocalModelList();
    return;
  }

  if (apiAgent?.envKeys?.[providerKey] && provider?.envVar) {
    els['api-key-hint'].textContent =
      `Leave blank to use ${provider.envVar} from the companion. Saved only in this Chrome profile.`;
  } else {
    els['api-key-hint'].textContent =
      "Saved only in this Chrome profile. Never saved with your resume. Leave blank to use the companion's existing provider credentials.";
  }

  cancelLocalModelRequest();
  const models = isApi ? provider?.models || [] : [];
  apiModelPicker.setModels(models, 'Provider default');
  els['api-model-hint'].textContent = '';
}

function renderEfforts() {
  const metadata = getCliEffortOptions(
    agentStatus(),
    els.model.value,
    els.effort.value || state.settings.effort || '',
  );
  els.effort.replaceChildren(...metadata.options.map((entry) => new Option(entry.label, entry.value)));
  els.effort.value = metadata.value;
  els.effort.disabled = metadata.disabled || state.importing;
}

function updateNotice() {
  const file = els['resume-file'].files[0];
  const selection = readBackendChoices();
  const configuredOrigin = state.health?.agents?.find((agent) => agent.id === 'api')
    ?.providers?.[selection.apiProvider]?.configuredEndpointOrigin;
  const route = describeBackendRoute({
    ...selection,
    apiBaseUrl: selection.apiBaseUrl || configuredOrigin,
    onDeviceVerified: state.health?.inferenceRouting?.onDeviceVerified === true &&
      selection.apiBaseUrl === getLocalApiSettings(state.settings).apiBaseUrl,
  });
  const credentialHint = selection.agentId === 'api' && configuredOrigin && !selection.apiBaseUrl && selection.apiKey
    ? ' Enter the endpoint URL to use your API key with this address.' : '';
  els['backend-disclosure'].textContent = `${route.detail}${credentialHint} Tailoring can send job text, relevant resume evidence, and your message.`;
  const format = file && resumeUploadFormat(file);
  templatePicker.setFormat(format);
  const pdfNotice = selection.agentId === 'api' && selection.apiProvider === 'local'
    ? 'The Companion first checks whether it can format the PDF directly. If needed, it sends the masked text to your selected model server.'
    : 'PDF conversion uses your selected AI backend. Review the editable result before using it. Provider usage charges may apply.';
  els['sharing-notice'].textContent = file && !format
    ? 'Choose a PDF or LaTeX (.tex) resume up to 8 MB.'
    : format === 'tex'
      ? 'Your LaTeX file will be compiled locally. This import does not send it to an AI backend.'
      : pdfNotice;
  els.import.disabled = !state.ready || !format || state.importing || Boolean(state.pendingImport);
  els['resume-file'].disabled = els['resume-templates'].disabled = state.importing || Boolean(state.pendingImport);
  els['template-locked'].hidden = !state.pendingImport;
}

function renderBackend({
  preferredModel = els.model.value || (els.agent.value === state.settings.agentId ? state.settings.model : '') || '',
  preserveSaveStatus = false,
} = {}) {
  const agent = agentStatus();
  const apiAgent = state.health?.agents?.find((entry) => entry.id === 'api');
  const isApi = els.agent.value === 'api';
  els['cli-model-field'].hidden = isApi;
  els['api-options'].hidden = !isApi;
  els['local-only-option'].hidden = !isLocalEndpoint();
  els['api-base-url'].disabled = !isApi || state.importing;
  els['backend-detail'].hidden = isApi && Boolean(state.health);
  const provider = agent?.providers?.[els['api-provider'].value];
  renderApiModels(isApi, provider, apiAgent);
  const models = isApi ? [] : agent?.models || [];
  els.model.replaceChildren(
    new Option('Backend default', ''),
    ...models
      .filter((entry) => entry.id && entry.id !== 'default' && entry.id !== 'cli-default')
      .map((entry) => new Option(entry.label || entry.id, entry.id)),
  );
  if ([...els.model.options].some((option) => option.value === preferredModel)) els.model.value = preferredModel;
  if (!state.health) {
    els['backend-detail'].textContent = 'Connect the companion to discover installed agents and their models.';
  } else if (isApi) {
    els['backend-detail'].textContent = '';
  } else if (!agent?.installed) {
    els['backend-detail'].textContent =
      `${agent?.label || els.agent.selectedOptions[0]?.textContent || 'The selected CLI'} is not installed. Install and sign in to it, then reconnect, or choose API key / local endpoint.`;
  } else if (!agent.authenticated) {
    els['backend-detail'].textContent = agent.message || 'Sign in to the selected CLI in your terminal, then reconnect.';
  } else {
    els['backend-detail'].textContent = ['codex', 'claude'].includes(agent.id)
      ? getCliModelHint(agent)
      : `${agent.label || 'Selected backend'} is ready.`;
  }
  renderEfforts();
  updateNotice();
  updateBackendStatusBadge();
  refreshSaveButton({ preserveStatus: preserveSaveStatus });
}

async function browseArchiveDir() {
  if (state.importing || state.archiveSaving || state.archivePicking || !state.health) return;
  state.archivePicking = true;
  refreshArchiveControls();
  refreshSaveButton({ preserveStatus: true });
  setArchiveStatus('Choose a folder in the system dialog…');
  let selectedPath = '';
  try {
    const result = await request('/api/setup/archive/pick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialDir: els['archive-dir'].value.trim() }),
      signal: AbortSignal.timeout(125_000),
    });
    if (result.cancelled || !result.path) {
      setArchiveStatus('');
      return;
    }
    selectedPath = result.path;
  } catch (error) {
    setArchiveStatus(error.message, 'error');
    return;
  } finally {
    state.archivePicking = false;
    refreshArchiveControls();
    refreshSaveButton({ preserveStatus: true });
  }
  els['archive-dir'].value = selectedPath;
  await applyArchiveDir();
}

async function applyArchiveDir({ reset = false } = {}) {
  if (state.importing || state.archiveSaving || !state.health) return false;
  const target = els['archive-dir'].value.trim();
  if (!reset && !target) {
    setArchiveStatus('Enter a local folder path.', 'error');
    return false;
  }
  state.archiveSaving = true;
  refreshArchiveControls();
  refreshSaveButton({ preserveStatus: true });
  setArchiveStatus(reset ? 'Resetting archive folder…' : 'Updating archive folder…');
  try {
    const result = await request('/api/setup/archive', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reset ? { reset: true } : { resumeRepoDir: target }),
    });
    const displayDir = result.resumeArchiveRoot || result.defaultArchiveRoot || result.resumeRepoDir || '';
    state.archiveDir = displayDir;
    state.archiveCustom = Boolean(result.resumeArchiveRoot);
    els['archive-dir'].value = displayDir;
    const summary = result.resumeConfigured
      ? `Archive updated · Found ${result.masters?.join(', ') || 'resume.tex'}`
      : 'Archive updated · Ready to import a resume below';
    setArchiveStatus(summary, 'saved');
    void refreshMaster(serverUrl(), { changed: true }).catch(() => {});
    els['connection-detail'].textContent = result.resumeConfigured
      ? 'Your resume is configured. You can import a replacement below; existing files stay unchanged.'
      : 'The companion and LaTeX are ready. Choose your own resume below to finish setup.';
    return true;
  } catch (error) {
    setArchiveStatus(error.message, 'error');
    return false;
  } finally {
    state.archiveSaving = false;
    refreshArchiveControls();
    refreshSaveButton({ preserveStatus: true });
  }
}

async function connect() {
  if (state.importing) return;
  resetAgentConnectionTest();
  const generation = ++state.generation;
  state.ready = false;
  state.health = null;
  state.archiveDir = '';
  state.archiveCustom = false;
  els.retry.disabled = true;
  els.retry.textContent = 'Reconnect';
  els['connection-status'].textContent = 'Checking…';
  els['connection-status'].dataset.ready = 'false';
  setArchiveStatus('');
  refreshArchiveControls();
  errorMessage();
  renderBackend({ preserveSaveStatus: true });
  try {
    await pairCompanion(serverUrl(), { signal: AbortSignal.timeout(45_000) });
    const healthQuery = new URLSearchParams();
    if (inferencePolicyFor(readBackendChoices())) healthQuery.set('inferencePolicy', 'local-only');
    if (!backendChosen && !backendSelectionSaved && !state.settings.setupComplete) healthQuery.set('warmCandidate', '1');
    const [health, status] = await Promise.all([
      request(`/api/health${healthQuery.size ? `?${healthQuery}` : ''}`, {
        signal: AbortSignal.timeout(45_000),
      }),
      request('/api/setup/status', { signal: AbortSignal.timeout(15_000) }),
    ]);
    if (generation !== state.generation) return;
    state.health = health;
    state.ready = Boolean(health.latex?.installed);
    els['install-help'].hidden = state.ready;
    els['manual-pairing'].hidden = true;
    els['connection-status'].textContent = state.ready ? 'Connected' : 'Setup needed';
    els['connection-status'].dataset.ready = String(state.ready);
    const archiveDir = status.resumeArchiveRoot || status.defaultArchiveRoot || status.resumeRepoDir || '';
    void refreshMaster(serverUrl()).catch(() => {});
    state.archiveDir = archiveDir;
    state.archiveCustom = Boolean(status.resumeArchiveRoot);
    if (state.archiveCustom && els['archive-settings']) {
      els['archive-settings'].open = true;
    }
    if (document.activeElement !== els['archive-dir']) {
      els['archive-dir'].value = archiveDir;
    }
    refreshArchiveControls();
    els['connection-detail'].textContent = state.ready
      ? status.resumeConfigured
        ? 'Your resume is configured. You can import a replacement below; existing files stay unchanged.'
        : 'The companion and LaTeX are ready. Choose your own resume below to finish setup.'
      : 'Run the companion setup to automatically prepare LaTeX, then reconnect.';

    const chosen = health.agents?.find((entry) => entry.id === els.agent.value);
    const mayPreselect = !backendChosen && !backendSelectionSaved && !state.settings.setupComplete;
    const routing = health.inferenceRouting;
    if (mayPreselect && routing?.onDeviceVerified && routing.ollamaOrigin && routing.warmModel) {
      els.agent.value = 'api';
      els['api-provider'].value = 'local';
      apiDraftProvider = 'local';
      els['api-base-url'].value = `${routing.ollamaOrigin}/v1`;
      apiFormOrigin = routing.ollamaOrigin;
      els['api-key'].value = '';
      els['local-only-inference'].checked = true;
      apiModelPicker.setValue(routing.warmModel);
    } else if (mayPreselect && !isLocalEndpoint() && (!chosen?.installed || !chosen?.authenticated)) {
      const ready = health.agents?.find((entry) => entry.id !== 'api' && entry.installed && entry.authenticated);
      if (ready && !state.settings.apiKey) els.agent.value = ready.id;
      else if (!ready) els.agent.value = 'api';
    }
    renderBackend({ preserveSaveStatus: true });
  } catch (error) {
    if (generation !== state.generation) return;
    state.health = null;
    state.ready = false;
    state.archiveDir = '';
    state.archiveCustom = false;
    els['install-help'].hidden = false;
    els['manual-pairing'].hidden = error.code === 'COMPANION_UPDATE_REQUIRED';
    els['connection-status'].textContent = error.code === 'COMPANION_UPDATE_REQUIRED' ? 'Update companion' : 'Not connected';
    refreshArchiveControls();
    els['connection-detail'].textContent = error.code === 'COMPANION_UPDATE_REQUIRED'
      ? 'Run the setup command above, reload Paint It Black, then reconnect.'
      : 'Run the companion setup, then reconnect. Keep this page open while setup finishes.';
    errorMessage(error.message);
    renderBackend({ preserveSaveStatus: true });
  } finally {
    els.retry.disabled = false;
    updateNotice();
  }
}

els['pair-with-code'].addEventListener('click', async () => {
  const button = els['pair-with-code'];
  button.disabled = true;
  errorMessage();
  try {
    await pairCompanionWithCode(serverUrl(), els['pairing-code'].value.trim(), { signal: AbortSignal.timeout(5000) });
    els['pairing-code'].value = '';
    await connect();
  } catch (error) {
    errorMessage(error.message);
  } finally {
    button.disabled = false;
  }
});

async function saveUnifiedSettings(event) {
  event.preventDefault();
  if (state.importing || state.saving || state.archiveSaving) return;

  try {
    serverUrl();
    els['server-url'].setCustomValidity('');
  } catch (err) {
    els['server-url'].setCustomValidity(err.message);
    els['server-url'].reportValidity();
    return;
  }

  if (!validateApiBaseUrl()) {
    els['api-base-url'].reportValidity();
    return;
  }

  const archiveChanged = isArchiveDirty();
  const patch = changedSettings();
  if (!archiveChanged && !Object.keys(patch).length) return;

  state.saving = true;
  refreshSaveButton({ preserveStatus: true });
  setSaveStatus('Saving…');

  try {
    if (archiveChanged) {
      const archiveOk = await applyArchiveDir();
      if (!archiveOk) {
        setSaveStatus('Could not update resume archive folder.', 'error');
        return;
      }
    }
    if (Object.keys(patch).length) {
      const previousServerUrl = normalizeServerUrl(state.settings.serverUrl);
      state.settings = await saveSettings(patch);
      apiDrafts.clear();
      applyPageHeading();
      if (normalizeServerUrl(state.settings.serverUrl) !== previousServerUrl) {
        void connect();
      }
    }
    setSaveStatus('Settings saved.', 'saved');
  } catch {
    setSaveStatus('Could not save settings. Try again.', 'error');
  } finally {
    state.saving = false;
    refreshSaveButton({ preserveStatus: true });
  }
}

async function importResume() {
  if (state.importing || state.pendingImport || !state.ready) return;
  const file = els['resume-file'].files[0];
  if (!file) return;
  const template = templatePicker.selected();
  errorMessage();
  const format = resumeUploadFormat(file);
  if (!format) {
    errorMessage('Choose a PDF or LaTeX (.tex) resume up to 8 MB.');
    return;
  }
  state.importing = true;
  resetAgentConnectionTest();
  if (localModelsRequest) {
    cancelLocalModelRequest();
    els['api-model-hint'].textContent = 'Refresh models to check this endpoint, or enter a model ID manually.';
  }
  for (const control of els['setup-form'].elements) control.disabled = true;
  els['success'].hidden = true;
  originalPdf.clear();
  els.progress.textContent =
    format === 'pdf'
      ? 'Reading your PDF and checking the converted page… This can take a few minutes.'
      : 'Preparing any required LaTeX packages and rendering your resume…';
  try {
    const validatedUrl = serverUrl();
    const choices = { ...readBackendChoices(), serverUrl: validatedUrl };
    const model = choices.agentId === 'api' ? choices.customModel : choices.model;
    // Snapshot the exact upload once, even if the source file changes on disk.
    const pdf = format === 'pdf' ? new Blob([await file.arrayBuffer()], { type: 'application/pdf' }) : null;
    const result = await requestImportPreview(request, validatedUrl, {
      filename: file.name,
      format,
      contentBase64: await encodeResumeUpload(pdf || file),
      ...choices,
      model,
      inferencePolicy: inferencePolicyFor(choices),
    }, template);
    const manualOnly = result.canTailor === false;
    const layoutName = els['template-name'].textContent;
    state.pendingImport = { reviewId: result.reviewId, choices, filename: result.filename || file.name, manualOnly, template, layoutName };
    els.progress.textContent = '';
    els['success-title'].textContent = 'Review your import';
    const capabilities = els['import-capabilities'];
    capabilities.hidden = typeof result.canTailor !== 'boolean';
    capabilities.classList.toggle('warning', manualOnly);
    capabilities.textContent = manualOnly
      ? 'This template has no recognized fields for automatic tailoring. To enable Generate Resume, import a text-based PDF or use standard LaTeX sections and bullets.'
      : result.editableBullets
        ? `${result.editableBullets} editable ${result.editableBullets === 1 ? 'bullet' : 'bullets'} found. Check the preview for missing content before saving.`
        : 'Only summary or skills fields are available for tailoring. No editable bullets were found.';
    els['success-detail'].textContent = `${state.pendingImport.filename} · ${result.pages} ${result.pages === 1 ? 'page' : 'pages'}`;
    els['success-detail'].textContent += ` · ${layoutName}`;
    if (result.localLayout) els['success-detail'].textContent += ' · Formatted locally without AI';
    els['review-pdf'].textContent = pdf ? 'Review editable conversion' : 'Review imported PDF';
    els['review-pdf'].href = pdfTabUrl({ serverUrl: validatedUrl,
      resource: `/api/setup/resume/pdf?review=${encodeURIComponent(result.reviewId)}`, filename: 'imported-resume.pdf' });
    if (pdf) originalPdf.show(pdf);
    els['activate-import'].hidden = els['discard-import'].hidden = false;
    els['resume-folder-hint'].hidden = els.done.hidden = true;
    els['resume-folder'].textContent = '';
    els.success.hidden = false;
    els.success.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) {
    els.progress.textContent = '';
    errorMessage(
      error.name === 'TimeoutError'
        ? 'Import is still taking too long. Reconnect to check the companion before trying again.'
        : error.message,
    );
  } finally {
    state.importing = false;
    for (const control of els['setup-form'].elements) control.disabled = false;
    els['api-base-url'].disabled = els.agent.value !== 'api';
    els['refresh-local-models'].disabled = !state.health;
    renderEfforts();
    updateNotice();
    refreshArchiveControls();
    refreshSaveButton({ preserveStatus: true });
  }
}

async function finishImport(activate) {
  const pending = state.pendingImport;
  if (!pending || state.importing) return;
  if (activate && pending.template?.id !== templatePicker.selected()?.id) {
    errorMessage('The template changed. Discard this import and review the new template.');
    return;
  }
  state.importing = true;
  els['activate-import'].disabled = els['discard-import'].disabled = true;
  errorMessage();
  try {
    const result = await request(`/api/setup/resume/${activate ? 'activate' : 'discard'}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reviewId: pending.reviewId }),
    }, pending.choices.serverUrl);
    state.pendingImport = null;
    if (!activate) {
      els.success.hidden = true;
      originalPdf.clear();
      $('template-summary').focus();
      return;
    }
    state.settings = await saveSettings({ ...pending.choices, setupComplete: true });
    applyPageHeading();
    els['success-title'].textContent = pending.manualOnly ? 'Resume imported' : 'Resume ready';
    els['success-detail'].textContent = pending.manualOnly
      ? `${pending.filename} was saved as your master.` : `${pending.filename} is ready to tailor.`;
    els['success-detail'].textContent += ` Template · ${pending.layoutName}`;
    els['review-pdf'].href = pdfTabUrl({ serverUrl: pending.choices.serverUrl, resource: '/api/setup/resume/pdf', filename: 'imported-resume.pdf' });
    els['resume-folder'].textContent = result.resumeRepoDir;
    els['activate-import'].hidden = els['discard-import'].hidden = true;
    els['resume-folder-hint'].hidden = els.done.hidden = false;
    setSaveStatus('Settings saved.', 'saved');
    await refreshMaster(pending.choices.serverUrl, { changed: true, imported: true })
      .catch(() => setSaveStatus('Master updated. Reconnect to check the previous import.', 'saved'));
  } catch (error) {
    errorMessage(error.message);
  } finally {
    state.importing = false;
    els['activate-import'].disabled = els['discard-import'].disabled = false;
    updateNotice();
  }
}

function populateFieldsFromSettings(settings, { keepEdits = false } = {}) {
  const edits = keepEdits ? changedSettings() : {};
  const saved = savedDraftFromSettings(settings);
  const apiEdited = ['apiProvider', 'apiKey', 'apiBaseUrl', 'customModel'].some((key) => key in edits);

  if (!('serverUrl' in edits)) els['server-url'].value = saved.serverUrl;
  if (!('agentId' in edits)) els.agent.value = saved.agentId;
  if (!apiEdited) {
    els['api-provider'].value = saved.apiProvider;
    apiDraftProvider = els['api-provider'].value;
    apiModelPicker.setValue(saved.customModel);
    els['api-key'].value = saved.apiKey;
    els['api-base-url'].value = saved.apiBaseUrl;
    apiFormOrigin = modelEndpointOrigin(els['api-base-url'].value);
  }
  if (!('autoSaveAs' in edits)) els['auto-save-as'].checked = saved.autoSaveAs;
  if (!('fastMode' in edits)) els['setting-fast-mode'].checked = saved.fastMode;
  if (!('inferencePolicy' in edits)) els['local-only-inference'].checked = saved.inferencePolicy === 'local-only';

  renderBackend({
    preferredModel: !('model' in edits) ? saved.model : els.model.value,
    preserveSaveStatus: keepEdits,
  });
  if (!('effort' in edits) && [...els.effort.options].some((o) => o.value === saved.effort)) {
    els.effort.value = saved.effort;
  }
  applyPageHeading();
  refreshSaveButton({ preserveStatus: keepEdits });
}

els.retry.addEventListener('click', connect);

els['server-url'].addEventListener('input', () => {
  els['server-url'].setCustomValidity('');
  resetAgentConnectionTest();
  state.ready = false;
  state.health = null;
  state.archiveDir = '';
  state.archiveCustom = false;
  state.generation += 1;
  els['connection-status'].textContent = 'Reconnect needed';
  els['connection-status'].dataset.ready = 'false';
  setArchiveStatus('');
  refreshArchiveControls();
  els['connection-detail'].textContent = 'Reconnect to check this companion address.';
  renderBackend();
});

els['archive-dir'].addEventListener('input', () => {
  setArchiveStatus('');
  refreshArchiveControls();
  refreshSaveButton();
});
els['btn-browse-archive'].addEventListener('click', () => {
  void browseArchiveDir();
});
els['btn-reset-archive'].addEventListener('click', () => {
  void applyArchiveDir({ reset: true });
});

els.agent.addEventListener('change', () => {
  backendChosen = true;
  renderBackend({ preferredModel: '' });
});

els['api-provider'].addEventListener('change', () => {
  apiDrafts.set(apiDraftProvider, {
    model: apiModelPicker.value,
    key: els['api-key'].value,
    baseUrl: els['api-base-url'].value,
  });
  apiDraftProvider = els['api-provider'].value;

  let next = apiDrafts.get(apiDraftProvider);
  if (!next) {
    if (apiDraftProvider === 'local') {
      const local = getLocalApiSettings(state.settings);
      next = { model: local.customModel, key: local.apiKey, baseUrl: local.apiBaseUrl };
    } else {
      const hosted = getHostedApiSettings(state.settings);
      next = hosted.apiProvider === apiDraftProvider
        ? { model: hosted.customModel, key: hosted.apiKey, baseUrl: hosted.apiBaseUrl }
        : { model: '', key: '', baseUrl: '' };
    }
  }

  apiModelPicker.setValue(next.model || '');
  els['api-key'].value = next.key || '';
  els['api-base-url'].value = next.baseUrl || '';
  apiFormOrigin = modelEndpointOrigin(els['api-base-url'].value);
  els['api-base-url'].setCustomValidity('');
  renderBackend();
});

els.model.addEventListener('change', () => {
  renderEfforts();
  refreshSaveButton();
});

for (const id of ['api-base-url', 'api-key']) {
  els[id].addEventListener('input', () => {
    if (id === 'api-base-url') {
      const endpointOrigin = modelEndpointOrigin(els['api-base-url'].value);
      if (endpointOrigin !== apiFormOrigin) els['api-key'].value = '';
      apiFormOrigin = endpointOrigin;
      els['api-base-url'].setCustomValidity('');
    }
    updateNotice();
    refreshSaveButton();
    if (!isLocalEndpoint()) {
      updateBackendStatusBadge();
      return;
    }
    state.localEndpointReachable = false;
    updateBackendStatusBadge();
    cancelLocalModelRequest();
    apiModelPicker.setModels([], 'Select a model');
    els['refresh-local-models'].disabled = !state.health;
    els['api-model-hint'].textContent = 'Refresh models to check this endpoint, or enter a model ID manually.';
  });
  els[id].addEventListener('change', () => {
    if (isLocalEndpoint()) void refreshLocalModelList();
  });
}

for (const id of ['agent', 'model', 'api-provider', 'api-model-select', 'api-model', 'effort', 'api-base-url', 'api-key']) {
  els[id].addEventListener('input', resetAgentConnectionTest);
}

for (const id of ['api-model-select', 'api-model', 'effort', 'auto-save-as', 'setting-fast-mode']) {
  els[id].addEventListener('input', () => refreshSaveButton());
  els[id].addEventListener('change', () => refreshSaveButton());
}

els['refresh-local-models'].addEventListener('click', refreshLocalModelList);
els['local-only-inference'].addEventListener('change', () => {
  resetAgentConnectionTest();
  updateNotice();
  refreshSaveButton();
  void refreshLocalModelList();
});
els['test-agent-connection'].addEventListener('click', runAgentConnectionTest);
for (const id of ['resume-file', 'resume-templates']) {
  els[id].addEventListener('change', () => {
    errorMessage();
    if (!state.pendingImport) {
      els.success.hidden = true;
      originalPdf.clear();
    }
    updateNotice();
  });
}
els.import.addEventListener('click', importResume);
els['activate-import'].addEventListener('click', () => { void finishImport(true); });
els['discard-import'].addEventListener('click', () => { void finishImport(false); });
els['setup-form'].addEventListener('submit', saveUnifiedSettings);
els.done.addEventListener('click', () => window.close());

const { settings: savedSettings } = await chrome.storage.local.get('settings');
backendSelectionSaved = Boolean(savedSettings && Object.hasOwn(savedSettings, 'agentId'));
state.settings = settingsWithDefaults(savedSettings);
populateFieldsFromSettings(state.settings, { keepEdits: false });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings || state.saving || state.importing) return;
  const previousUrl = normalizeServerUrl(readBackendChoices().serverUrl);
  backendSelectionSaved = Boolean(changes.settings.newValue && Object.hasOwn(changes.settings.newValue, 'agentId'));
  state.settings = settingsWithDefaults(changes.settings.newValue);
  populateFieldsFromSettings(state.settings, { keepEdits: true });
  if (normalizeServerUrl(readBackendChoices().serverUrl) !== previousUrl) void connect();
});

function initSectionScrollspy() {
  const navLinks = [...document.querySelectorAll('.section-nav a')];
  const sections = [...document.querySelectorAll('main section[id]')];
  if (!navLinks.length || !sections.length) return;

  if (CSS.supports('scroll-target-group: auto')) {
    const syncAriaCurrent = () => {
      const currentLink = document.querySelector('.section-nav a:target-current');
      for (const link of navLinks) {
        link.setAttribute('aria-current', link === currentLink ? 'true' : 'false');
      }
    };
    syncAriaCurrent();
    document.addEventListener('scrollend', syncAriaCurrent, { passive: true });
    return;
  }

  const setActiveById = (id) => {
    for (const link of navLinks) {
      const isActive = link.getAttribute('href') === `#${id}`;
      link.classList.toggle('target-current', isActive);
      link.setAttribute('aria-current', String(isActive));
    }
  };

  setActiveById(sections[0].id);
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          setActiveById(entry.target.id);
        }
      }
    },
    { rootMargin: '-25% 0px -60% 0px', threshold: 0 },
  );

  for (const section of sections) observer.observe(section);
}

initSectionScrollspy();
wireJobBoardPermission(els['btn-ats-permission'], els['ats-permission-status']);
connect();

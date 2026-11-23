import { getCliEffortOptions, getCliModelHint, getSavedApiModel } from '../sidepanel/model-options.js';
import { saveSettings } from '../settings-store.js';
import { discoverLocalModels } from '../local-models.js';
import { createApiModelPicker } from '../model-picker.js';
import { testAgentConnection } from '../agent-connection.js';

const $ = (id) => document.getElementById(id);
const ids = ['server-url', 'retry', 'connection-status', 'connection-detail', 'install-help', 'agent', 'model', 'cli-model-field', 'backend-detail', 'api-options', 'api-provider', 'api-model', 'api-model-select', 'api-model-manual', 'api-model-back', 'api-model-hint', 'api-key', 'api-key-hint', 'api-base-url', 'api-base-url-label', 'api-base-url-hint', 'refresh-local-models', 'effort', 'test-agent-connection', 'agent-connection-status', 'resume-file', 'sharing-notice', 'import', 'progress', 'error', 'success', 'success-detail', 'review-pdf', 'resume-folder', 'done', 'setup-form'];
const els = Object.fromEntries(ids.map((id) => [id, $(id)]));
const apiModelPicker = createApiModelPicker({
  select: els['api-model-select'], input: els['api-model'], manual: els['api-model-manual'],
  back: els['api-model-back'], defaultLabel: 'Provider default',
});
const state = { settings: {}, health: null, ready: false, importing: false, generation: 0 };
const apiDrafts = new Map();
let apiDraftProvider = '';
let localModelsRequest;
let agentTestRequest;
let backendChosen = false;

function serverUrl() {
  let url;
  try { url = new URL(els['server-url'].value.trim()); } catch { /* Use the message below. */ }
  if (url?.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new Error('Use the HTTP address of the companion on this computer, such as http://127.0.0.1:8787.');
  }
  return url.origin;
}

function errorMessage(message = '') {
  els.error.textContent = message;
  els.error.hidden = !message;
}

async function request(endpoint, options = {}) {
  const response = await fetch(serverUrl() + endpoint, { cache: 'no-store', ...options });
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
    serverUrl: serverUrl(),
    agentId: els.agent.value,
    model: els.agent.value === 'api' ? '' : els.model.value,
    customModel: apiModelPicker.value,
    effort: els.effort.value,
    apiProvider: els['api-provider'].value,
    apiKey: els['api-key'].value.trim(),
    apiBaseUrl: els['api-base-url'].value.trim(),
  };
}

function setAgentTestStatus(message, error = false) {
  const status = els['agent-connection-status'];
  status.textContent = message;
  status.dataset.state = error ? 'error' : '';
}

function resetAgentConnectionTest() {
  agentTestRequest?.abort();
  agentTestRequest = null;
  els['test-agent-connection'].disabled = state.importing;
  setAgentTestStatus('');
}

async function runAgentConnectionTest() {
  if (state.importing || agentTestRequest) return;
  backendChosen = true;
  const request = new AbortController();
  agentTestRequest = request;
  els['test-agent-connection'].disabled = true;
  setAgentTestStatus('Testing connection…');
  try {
    const { serverUrl, agentId, model, customModel, effort, apiProvider, apiKey, apiBaseUrl } = readBackendChoices();
    const credentials = agentId === 'api' ? { apiProvider, apiKey, apiBaseUrl } : {};
    await testAgentConnection({
      serverUrl, agentId, model: agentId === 'api' ? customModel : model, effort,
      ...credentials, signal: request.signal,
    });
    if (agentTestRequest === request) setAgentTestStatus('Connection successful.');
  } catch (error) {
    if (agentTestRequest === request) setAgentTestStatus(error.message, true);
  } finally {
    if (agentTestRequest === request) {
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
  if (!isLocalEndpoint()) return;
  const refresh = els['refresh-local-models'];
  const hint = els['api-model-hint'];
  refresh.disabled = !state.health || state.importing;
  apiModelPicker.setModels([], 'Select a model');
  if (!state.health) {
    hint.textContent = 'Connect the companion to load local models, or enter a model ID manually.';
    return;
  }
  if (state.importing) return;

  const request = new AbortController();
  localModelsRequest = request;
  refresh.disabled = true;
  hint.textContent = 'Loading models from your local endpoint…';
  try {
    const models = await discoverLocalModels({
      serverUrl: serverUrl(), baseUrl: els['api-base-url'].value.trim(),
      apiKey: els['api-key'].value.trim(), signal: request.signal,
    });
    if (localModelsRequest !== request) return;
    apiModelPicker.setModels(models, models.length === 1 ? 'Auto (only installed model)' : 'Select a model');
    hint.textContent = localModelHint(models.length);
  } catch (error) {
    if (localModelsRequest !== request) return;
    hint.textContent = `${error.message} You can still enter a model ID manually.`;
  } finally {
    if (localModelsRequest === request) {
      localModelsRequest = null;
      refresh.disabled = state.importing;
    }
  }
}

function renderApiModels(isApi, provider) {
  const local = isLocalEndpoint();
  els['refresh-local-models'].hidden = !local;
  els['api-base-url-label'].textContent = local ? 'Local endpoint base URL (optional)' : 'API base URL (optional)';
  els['api-base-url'].placeholder = provider?.baseUrl || (local ? 'http://127.0.0.1:11434/v1' : 'Default provider endpoint');
  els['api-base-url-hint'].hidden = !local;
  els['api-key'].placeholder = local ? 'Optional local API key' : 'Your provider API key';
  els['api-key-hint'].textContent = local
    ? 'Enter a key only if your local endpoint requires one.'
    : "Saved only in this Chrome profile. Never saved with your resume. Leave blank to use the companion's existing provider credentials.";

  if (local) {
    void refreshLocalModelList();
    return;
  }
  cancelLocalModelRequest();
  const models = isApi ? provider?.models || [] : [];
  apiModelPicker.setModels(models, 'Provider default');
  els['api-model-hint'].textContent = '';
}

function renderEfforts() {
  const metadata = getCliEffortOptions(agentStatus(), els.model.value, els.effort.value || state.settings.effort || '');
  els.effort.replaceChildren(...metadata.options.map((entry) => new Option(entry.label, entry.value)));
  els.effort.value = metadata.value;
  els.effort.disabled = metadata.disabled || state.importing;
}

function updateNotice() {
  const file = els['resume-file'].files[0];
  const agent = agentStatus();
  const isApi = els.agent.value === 'api';
  const provider = agent?.providers?.[els['api-provider'].value];
  const label = isApi ? (provider?.label || els['api-provider'].selectedOptions[0]?.textContent || 'the selected provider') : (agent?.label || els.agent.selectedOptions[0]?.textContent || 'the selected backend');
  const destination = isApi && els['api-base-url'].value.trim() ? `${label} at ${els['api-base-url'].value.trim()}` : label;
  els['sharing-notice'].textContent = file?.name.toLowerCase().endsWith('.tex')
    ? 'Your LaTeX file will be compiled locally. This import does not send it to an AI backend.'
    : `Importing a PDF sends its extracted resume text to ${destination} for conversion. Review the editable result before using it. AI conversion may use tokens or incur provider charges.`;
  els.import.disabled = !state.ready || !file || state.importing;
}

function renderBackend({ preferredModel = els.model.value || (els.agent.value === state.settings.agentId ? state.settings.model : '') || '' } = {}) {
  const agent = agentStatus();
  const isApi = els.agent.value === 'api';
  els['cli-model-field'].hidden = isApi;
  els['api-options'].hidden = !isApi;
  els['api-base-url'].disabled = !isApi || state.importing;
  els['backend-detail'].hidden = isApi && Boolean(state.health);
  const provider = agent?.providers?.[els['api-provider'].value];
  renderApiModels(isApi, provider);
  const models = isApi ? [] : agent?.models || [];
  els.model.replaceChildren(new Option('Backend default', ''), ...models.filter((entry) => entry.id && entry.id !== 'default' && entry.id !== 'cli-default').map((entry) => new Option(entry.label || entry.id, entry.id)));
  if ([...els.model.options].some((option) => option.value === preferredModel)) els.model.value = preferredModel;
  if (!state.health) els['backend-detail'].textContent = 'Connect the companion to discover installed agents and their models.';
  else if (isApi) els['backend-detail'].textContent = '';
  else if (!agent?.installed) els['backend-detail'].textContent = `${agent?.label || els.agent.selectedOptions[0]?.textContent || 'The selected CLI'} is not installed. Install and sign in to it, then reconnect, or choose API key / local endpoint.`;
  else if (!agent.authenticated) els['backend-detail'].textContent = agent.message || 'Sign in to the selected CLI in your terminal, then reconnect.';
  else els['backend-detail'].textContent = ['codex', 'claude'].includes(agent.id) ? getCliModelHint(agent) : `${agent.label || 'Selected backend'} is ready.`;
  renderEfforts();
  updateNotice();
}

async function connect() {
  if (state.importing) return;
  resetAgentConnectionTest();
  const generation = ++state.generation;
  state.ready = false;
  state.health = null;
  els.retry.disabled = true;
  els['connection-status'].textContent = 'Checking…';
  els['connection-status'].dataset.ready = 'false';
  errorMessage();
  renderBackend();
  try {
    serverUrl();
    try {
      await request('/api/health', { signal: AbortSignal.timeout(1500) });
    } catch {
      await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' }).catch(() => {});
    }
    const [health, status] = await Promise.all([
      request('/api/health', { signal: AbortSignal.timeout(45_000) }),
      request('/api/setup/status', { signal: AbortSignal.timeout(15_000) }),
    ]);
    if (generation !== state.generation) return;
    state.health = health;
    state.ready = Boolean(health.latex?.installed);
    els['install-help'].hidden = state.ready;
    els['connection-status'].textContent = state.ready ? 'Connected' : 'Setup needed';
    els['connection-status'].dataset.ready = String(state.ready);
    els['connection-detail'].textContent = state.ready
      ? status.resumeConfigured ? 'Your resume is configured. You can import a replacement below; existing files stay unchanged.' : 'The companion and LaTeX are ready. Choose your own resume below to finish setup.'
      : 'Run the companion setup to automatically prepare LaTeX, then reconnect.';
    const chosen = health.agents?.find((entry) => entry.id === els.agent.value);
    if (!backendChosen && !isLocalEndpoint() && (!chosen?.installed || !chosen?.authenticated)) {
      const ready = health.agents?.find((entry) => entry.id !== 'api' && entry.installed && entry.authenticated);
      if (ready && !state.settings.setupComplete && !state.settings.apiKey) els.agent.value = ready.id;
      else if (!ready && !state.settings.setupComplete) els.agent.value = 'api';
    }
    renderBackend();
  } catch (error) {
    if (generation !== state.generation) return;
    state.health = null;
    state.ready = false;
    els['install-help'].hidden = false;
    els['connection-status'].textContent = 'Not connected';
    els['connection-detail'].textContent = 'Run the one-time companion setup, then reconnect. Keep this page open while setup finishes.';
    errorMessage(error.message);
    renderBackend();
  } finally {
    els.retry.disabled = false;
    updateNotice();
  }
}

function encodeFile(bytes) {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 16_384) binary += String.fromCharCode(...bytes.subarray(start, start + 16_384));
  return btoa(binary);
}

async function importResume(event) {
  event.preventDefault();
  if (state.importing || !state.ready) return;
  const file = els['resume-file'].files[0];
  if (!file) return;
  errorMessage();
  const format = file.name.split('.').pop().toLowerCase();
  if (!['pdf', 'tex'].includes(format) || !file.size || file.size > 8 * 1024 * 1024) {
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
  els['server-url'].disabled = true;
  els.retry.disabled = true;
  els['success'].hidden = true;
  els.progress.textContent = format === 'pdf' ? 'Reading your PDF, converting it with the selected backend, and checking the one-page result… This can take a few minutes.' : 'Preparing any required LaTeX packages and checking your one-page resume…';
  try {
    const choices = readBackendChoices();
    const model = choices.agentId === 'api' ? choices.customModel : choices.model;
    const result = await request('/api/setup/resume', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name, format, contentBase64: encodeFile(new Uint8Array(await file.arrayBuffer())), ...choices, model }),
      signal: AbortSignal.timeout(12 * 60_000),
    });
    state.settings = await saveSettings({ ...choices, setupComplete: true });
    els.progress.textContent = '';
    els['success-detail'].textContent = `${result.filename || file.name} is now your editable one-page resume. Its original and compiled PDF are saved locally.`;
    els['review-pdf'].href = choices.serverUrl + '/api/setup/resume/pdf';
    els['resume-folder'].textContent = result.resumeRepoDir || '';
    els.success.hidden = false;
    els.success.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) {
    els.progress.textContent = '';
    errorMessage(error.name === 'TimeoutError' ? 'Import is still taking too long. Reconnect to check the companion before trying again.' : error.message);
  } finally {
    state.importing = false;
    for (const control of els['setup-form'].elements) control.disabled = false;
    els['api-base-url'].disabled = els.agent.value !== 'api';
    els['refresh-local-models'].disabled = !state.health;
    els['server-url'].disabled = false;
    els.retry.disabled = false;
    renderEfforts();
    updateNotice();
  }
}

els.retry.addEventListener('click', connect);
els['server-url'].addEventListener('input', () => {
  resetAgentConnectionTest();
  state.ready = false;
  state.health = null;
  state.generation += 1;
  els['connection-status'].textContent = 'Reconnect needed';
  els['connection-status'].dataset.ready = 'false';
  els['connection-detail'].textContent = 'Reconnect to check this companion address.';
  renderBackend();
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
  const draft = apiDrafts.get(apiDraftProvider);
  apiModelPicker.setValue(draft?.model || '');
  els['api-key'].value = draft?.key || '';
  els['api-base-url'].value = draft?.baseUrl || '';
  renderBackend();
});
els.model.addEventListener('change', renderEfforts);
for (const id of ['api-base-url', 'api-key']) {
  els[id].addEventListener('input', () => {
    if (id === 'api-base-url') updateNotice();
    if (!isLocalEndpoint()) return;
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
els['refresh-local-models'].addEventListener('click', refreshLocalModelList);
els['test-agent-connection'].addEventListener('click', runAgentConnectionTest);
els['resume-file'].addEventListener('change', updateNotice);
els['setup-form'].addEventListener('submit', importResume);
els.done.addEventListener('click', () => window.close());

const stored = await chrome.storage.local.get('settings');
state.settings = stored.settings || {};
els['server-url'].value = state.settings.serverUrl || 'http://127.0.0.1:8787';
els.agent.value = state.settings.agentId || 'codex';
if (!els.agent.value) els.agent.value = 'codex';
els['api-provider'].value = state.settings.apiProvider || 'openai';
if (!els['api-provider'].value) els['api-provider'].value = 'openai';
apiDraftProvider = els['api-provider'].value;
apiModelPicker.setValue(getSavedApiModel(state.settings));
els['api-key'].value = state.settings.apiKey || '';
els['api-base-url'].value = state.settings.apiBaseUrl || '';
renderBackend();
connect();

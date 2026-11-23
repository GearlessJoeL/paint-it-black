import { DEFAULT_SETTINGS, normalizeServerUrl, readSettings, saveSettings } from '../settings-store.js';

const byId = (id) => document.getElementById(id);
const els = {
  form: byId('settings-form'), fields: byId('settings-fields'),
  provider: byId('api-provider-select'), key: byId('api-key-input'),
  keyHint: byId('api-key-hint'), apiUrl: byId('api-base-url-input'),
  apiUrlLabel: byId('api-base-url-label'), apiUrlHint: byId('api-base-url-hint'),
  providerNote: byId('provider-change-note'), serverUrl: byId('setting-server-url'),
  check: byId('check-connection'), connection: byId('connection-status'),
  archive: byId('setting-repo-path'), autoSaveAs: byId('auto-save-as'),
  fastMode: byId('setting-fast-mode'), save: byId('save-settings'),
  saveStatus: byId('save-status'),
};

const apiDrafts = new Map();
let saved;
let editingProvider;
let cachedApiAgent;
let liveApiAgent;
let healthRequest;
let saving = false;

function readForm() {
  return {
    apiProvider: els.provider.value,
    apiKey: els.key.value.trim(),
    apiBaseUrl: els.apiUrl.value.trim().replace(/\/+$/, ''),
    serverUrl: normalizeServerUrl(els.serverUrl.value),
    autoSaveAs: els.autoSaveAs.checked,
    fastMode: els.fastMode.checked,
  };
}

function changedSettings() {
  if (!saved) return {};
  const draft = readForm();
  const patch = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== saved[key]));
  // The credentials belong to the provider. Supply the whole group when it changes.
  if ('apiProvider' in patch) {
    patch.apiKey = draft.apiKey;
    patch.apiBaseUrl = draft.apiBaseUrl;
  }
  return patch;
}

function setStatus(element, text, error = false) {
  element.textContent = text;
  element.dataset.state = error ? 'error' : '';
}

function refreshApiHints() {
  const provider = els.provider.value;
  const providerMeta = (liveApiAgent || cachedApiAgent)?.providers?.[provider];
  const local = provider === 'local';
  els.apiUrlLabel.textContent = local ? 'Local endpoint base URL' : 'API base URL';
  els.apiUrl.placeholder = providerMeta?.baseUrl || (local ? 'http://127.0.0.1:11434/v1' : 'Provider default');
  els.apiUrlHint.hidden = !local;
  if (local) {
    els.keyHint.textContent = 'Enter a key only if your local endpoint requires one. It is stored in this Chrome profile.';
  } else if (liveApiAgent?.envKeys?.[provider] && providerMeta?.envVar) {
    els.keyHint.textContent = `Leave blank to use ${providerMeta.envVar} from the companion. Keys entered here are sent to the companion and selected provider.`;
  } else {
    els.keyHint.textContent = 'Stored in this Chrome profile and sent to the companion and selected provider.';
  }
  els.providerNote.hidden = !saved || provider === saved.apiProvider;
}

function refreshSaveButton() {
  els.save.disabled = saving || Object.keys(changedSettings()).length === 0;
}

function renderSettings(settings, keepDraft) {
  const edits = keepDraft ? changedSettings() : {};
  const draft = readForm();
  const apiEdited = ['apiProvider', 'apiKey', 'apiBaseUrl'].some((key) => key in edits);
  const provider = [...els.provider.options].some((option) => option.value === settings.apiProvider)
    ? settings.apiProvider : DEFAULT_SETTINGS.apiProvider;
  saved = { ...settings, apiProvider: provider, serverUrl: normalizeServerUrl(settings.serverUrl) };

  if (!apiEdited) {
    els.provider.value = provider;
    editingProvider = provider;
    els.key.value = saved.apiKey;
    els.apiUrl.value = saved.apiBaseUrl;
  } else if (draft.apiProvider === provider && !('apiProvider' in edits)) {
    if (!('apiKey' in edits)) els.key.value = saved.apiKey;
    if (!('apiBaseUrl' in edits)) els.apiUrl.value = saved.apiBaseUrl;
  }
  if (!('serverUrl' in edits)) els.serverUrl.value = saved.serverUrl;
  if (!('autoSaveAs' in edits)) els.autoSaveAs.checked = saved.autoSaveAs;
  if (!('fastMode' in edits)) els.fastMode.checked = saved.fastMode;
  refreshApiHints();
  refreshSaveButton();
}

function validateUrl(input, { required = false } = {}) {
  input.setCustomValidity('');
  const value = input.value.trim();
  if (!value && !required) return true;
  let url;
  try { url = new URL(value); } catch { /* Show the message below. */ }
  const valid = url && ['http:', 'https:'].includes(url.protocol) &&
    !url.username && !url.password && !url.search && !url.hash;
  if (!valid) {
    input.setCustomValidity('Enter an HTTP or HTTPS URL without credentials, a query, or a fragment.');
  }
  return Boolean(valid);
}

function invalidateHealth() {
  healthRequest?.abort();
  healthRequest = null;
  liveApiAgent = null;
  els.archive.textContent = 'Unavailable';
  els.check.disabled = false;
  setStatus(els.connection, '');
  refreshApiHints();
}

async function checkCompanion() {
  if (!validateUrl(els.serverUrl, { required: true })) {
    els.serverUrl.reportValidity();
    return;
  }
  invalidateHealth();
  const request = new AbortController();
  healthRequest = request;
  els.check.disabled = true;
  setStatus(els.connection, 'Checking connection…');
  try {
    const response = await fetch(`${normalizeServerUrl(els.serverUrl.value)}/api/health`, {
      cache: 'no-store', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) throw new Error('Companion request failed');
    const health = await response.json();
    if (!Array.isArray(health?.agents)) throw new Error('Unexpected companion response');
    if (healthRequest !== request) return;
    liveApiAgent = health.agents.find((agent) => agent.id === 'api');
    els.archive.textContent = health.resumeConfigured === false
      ? 'No resume selected' : health.resumeRepoDir || 'Unavailable';
    setStatus(els.connection, 'Connected');
    refreshApiHints();
  } catch {
    if (healthRequest === request) {
      setStatus(els.connection, 'Could not connect. Check the address and make sure the companion is running.', true);
    }
  } finally {
    if (healthRequest === request) {
      healthRequest = null;
      els.check.disabled = false;
    }
  }
}

els.provider.addEventListener('change', () => {
  apiDrafts.set(editingProvider, { apiKey: els.key.value, apiBaseUrl: els.apiUrl.value });
  editingProvider = els.provider.value;
  const draft = apiDrafts.get(editingProvider) || (editingProvider === saved.apiProvider ? saved : null);
  els.key.value = draft?.apiKey || '';
  els.apiUrl.value = draft?.apiBaseUrl || '';
  els.apiUrl.setCustomValidity('');
  refreshApiHints();
  refreshSaveButton();
});

els.form.addEventListener('input', (event) => {
  if (event.target === els.serverUrl) invalidateHealth();
  if (event.target === els.serverUrl || event.target === els.apiUrl) event.target.setCustomValidity('');
  setStatus(els.saveStatus, '');
  refreshSaveButton();
});
els.check.addEventListener('click', checkCompanion);

els.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!saved || saving) return;
  const serverValid = validateUrl(els.serverUrl, { required: true });
  const apiValid = validateUrl(els.apiUrl);
  if (!serverValid || !apiValid) {
    els.form.reportValidity();
    return;
  }
  const patch = changedSettings();
  if (!Object.keys(patch).length) return;
  saving = true;
  els.fields.disabled = true;
  setStatus(els.saveStatus, 'Saving…');
  let conflictingSettings;
  try {
    const previousAddress = saved.serverUrl;
    const previousProvider = saved.apiProvider;
    const settings = await saveSettings((current) => {
      // A provider can change in another tab before its storage event arrives.
      // Keep a credential-only update from being applied to the new provider.
      if (!('apiProvider' in patch) && ('apiKey' in patch || 'apiBaseUrl' in patch) &&
        current.apiProvider !== previousProvider) {
        conflictingSettings = current;
        throw new Error('Provider changed');
      }
      return patch;
    });
    apiDrafts.clear();
    renderSettings(settings, false);
    setStatus(els.saveStatus, 'Settings saved.');
    if (saved.serverUrl !== previousAddress) void checkCompanion();
  } catch {
    if (conflictingSettings) renderSettings(conflictingSettings, true);
    setStatus(els.saveStatus, conflictingSettings
      ? 'The provider changed in another tab. Review the selected provider before saving again.'
      : 'Could not save settings. Try again.', true);
  } finally {
    saving = false;
    els.fields.disabled = false;
    refreshSaveButton();
  }
});

try {
  const [settings, cache] = await Promise.all([
    readSettings(), chrome.storage.local.get('cachedHealthAgents').catch(() => ({})),
  ]);
  cachedApiAgent = cache.cachedHealthAgents?.find?.((agent) => agent.id === 'api');
  renderSettings(settings, false);
  els.fields.disabled = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings || saving) return;
    const previousAddress = readForm().serverUrl;
    renderSettings({ ...DEFAULT_SETTINGS, ...changes.settings.newValue }, true);
    if (readForm().serverUrl !== previousAddress) void checkCompanion();
  });
  void checkCompanion();
} catch {
  setStatus(els.saveStatus, 'Could not load settings. Reload this page to try again.', true);
}

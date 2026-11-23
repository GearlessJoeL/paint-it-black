export const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:8787',
  agentId: 'antigravity',
  model: '',
  customModel: '',
  effort: 'low',
  apiProvider: 'openai',
  apiKey: '',
  apiBaseUrl: '',
  masterResume: 'auto',
  autoSaveAs: true,
  fastMode: true,
};

export const API_PROVIDER_LABELS = {
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  local: 'Local URL',
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
};

export function normalizeServerUrl(url) {
  return String(url || DEFAULT_SETTINGS.serverUrl).trim().replace(/\/+$/, '');
}

export function settingsWithDefaults(stored) {
  const settings = { ...DEFAULT_SETTINGS, ...stored, masterResume: 'auto' };
  if (settings.agentId === 'api' && settings.model) {
    settings.customModel ||= settings.model;
    settings.model = '';
  }
  return settings;
}

export async function readSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return settingsWithDefaults(settings);
}

export async function saveSettings(update) {
  // Extension pages share a lock so two forms can safely update the stored object.
  return navigator.locks.request('paint-it-black-settings', async () => {
    const current = await readSettings();
    const patch = typeof update === 'function' ? update(current) : update;
    if (Object.keys(patch).length === 0) return current;
    const next = settingsWithDefaults({ ...current, ...patch });
    if (next.apiProvider !== current.apiProvider) {
      if (!Object.hasOwn(patch, 'customModel')) next.customModel = '';
      if (next.agentId === 'api' && !Object.hasOwn(patch, 'model')) next.model = '';
    }
    await chrome.storage.local.set({ settings: next });
    return next;
  });
}

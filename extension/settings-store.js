import { storedSystemPrompt } from './shared/system-prompt.js';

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
  autoSaveAs: false,
  fastMode: true,
  language: 'en',
  systemPrompt: '',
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

export function sameApiDestination(left, right) {
  if (left.apiProvider !== right.apiProvider) return false;
  const endpoint = ({ apiBaseUrl }) => {
    const value = String(apiBaseUrl || '').trim();
    try { return new URL(value).origin; } catch { return value; }
  };
  return endpoint(left) === endpoint(right);
}

export function normalizeLanguageSetting(language) {
  const value = String(language || '').trim().toLowerCase();
  return value === 'zh' || value === 'zh-cn' || value.startsWith('zh-') ? 'zh-CN' : 'en';
}

export function settingsWithDefaults(stored) {
  const settings = {
    ...DEFAULT_SETTINGS,
    ...stored,
    masterResume: 'auto',
    language: normalizeLanguageSetting(stored?.language ?? DEFAULT_SETTINGS.language),
    systemPrompt: storedSystemPrompt(stored?.systemPrompt),
  };
  if (settings.agentId === 'api' && settings.model) {
    settings.customModel ||= settings.model;
    settings.model = '';
  }
  return settings;
}

function apiConnection(settings, apiProvider) {
  return {
    apiProvider,
    apiBaseUrl: settings?.apiBaseUrl || '',
    apiKey: settings?.apiKey || '',
    customModel: settings?.customModel || (settings?.agentId === 'api' ? settings.model : '') || '',
  };
}

export function getLocalApiSettings(settings) {
  const connection = settings.apiProvider === 'local' ? settings : settings.localApi;
  return apiConnection(connection, 'local');
}

export function getHostedApiSettings(settings) {
  const connection = settings.apiProvider === 'local' ? settings.hostedApi : settings;
  const provider = connection?.apiProvider || DEFAULT_SETTINGS.apiProvider;
  if (provider === 'local' || !Object.hasOwn(API_PROVIDER_LABELS, provider)) {
    return apiConnection(null, DEFAULT_SETTINGS.apiProvider);
  }
  return apiConnection(connection, provider);
}

function switchApiConnection(current, next, patch, toLocal) {
  const previous = toLocal ? getHostedApiSettings(current) : getLocalApiSettings(current);
  const target = toLocal ? getLocalApiSettings(current) : getHostedApiSettings(current);
  const restored = target.apiProvider === next.apiProvider ? target : apiConnection(null, next.apiProvider);
  next[toLocal ? 'hostedApi' : 'localApi'] = previous;
  delete next[toLocal ? 'localApi' : 'hostedApi'];
  for (const key of ['apiKey', 'apiBaseUrl', 'customModel']) {
    next[key] = Object.hasOwn(patch, key) ? patch[key] : restored[key];
  }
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
      const toLocal = next.apiProvider === 'local';
      if (toLocal !== (current.apiProvider === 'local')) switchApiConnection(current, next, patch, toLocal);
      else if (!Object.hasOwn(patch, 'customModel')) next.customModel = '';
      if (next.agentId === 'api' && !Object.hasOwn(patch, 'model')) next.model = '';
    }
    const previousConnection = current.apiProvider === next.apiProvider ? current
      : next.apiProvider === 'local' ? getLocalApiSettings(current)
      : current.apiProvider === 'local' ? getHostedApiSettings(current) : current;
    if (next.apiKey && [previousConnection.apiKey, current.apiKey].includes(next.apiKey) &&
        !sameApiDestination(previousConnection, next)) {
      next.apiKey = '';
    }
    for (const connection of ['hostedApi', 'localApi']) {
      const previous = current[connection];
      const updated = next[connection];
      if (previous?.apiKey && updated?.apiKey === previous.apiKey && !sameApiDestination(previous, updated)) {
        next[connection] = { ...updated, apiKey: '' };
      }
    }
    await chrome.storage.local.set({ settings: next });
    return next;
  });
}

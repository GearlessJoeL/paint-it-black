import { API_PROVIDER_LABELS } from '../settings-store.js';

const CLI_LABELS = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
};

export function modelEndpointOrigin(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch { /* The connection form validates the completed URL. */ }
  return '';
}

export function inferencePolicyFor({ agentId, apiProvider, inferencePolicy } = {}) {
  return agentId === 'api' && apiProvider === 'local' && inferencePolicy === 'local-only' ? 'local-only' : '';
}

export function describeBackendRoute({ agentId, apiProvider, apiBaseUrl, inferencePolicy, onDeviceVerified = false } = {}) {
  if (agentId !== 'api') {
    const name = CLI_LABELS[agentId] || 'AI CLI';
    return {
      label: `${name} cloud`,
      detail: `${name} runs its CLI on your computer and sends AI requests to its provider.`,
    };
  }

  const endpoint = String(apiBaseUrl || '').trim();
  let url;
  try { url = new URL(endpoint); } catch { /* The connection form validates the URL. */ }
  const host = url && ['http:', 'https:'].includes(url.protocol) && url.host;
  if (apiProvider === 'local') {
    if (inferencePolicyFor({ agentId, apiProvider, inferencePolicy })) {
      return onDeviceVerified
        ? { label: 'On device', detail: 'The companion checks that Ollama runs the selected model on this device without cloud access.' }
        : { label: 'On device only', detail: 'Requests are blocked until the companion verifies an on-device Ollama server.' };
    }
    const loopback = !endpoint || ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname);
    const label = loopback ? 'Local endpoint' : 'Custom endpoint';
    return {
      label,
      detail: `AI requests go to ${host || (loopback ? 'your local model server' : 'the endpoint you enter')}. That server may forward requests.`,
    };
  }
  if (endpoint) {
    return { label: 'Custom endpoint', detail: `AI requests go to ${host || 'the endpoint you enter'}, which may forward requests.` };
  }

  const name = API_PROVIDER_LABELS[apiProvider] || 'the selected provider';
  return { label: `${name} cloud`, detail: `AI requests go to ${name}.` };
}

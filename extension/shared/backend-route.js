import { API_PROVIDER_LABELS } from '../settings-store.js';
import { t, translateApiProviderLabel } from './i18n.js';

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
      label: t('route.cliCloudLabel', { name }),
      detail: t('route.cliCloudDetail', { name }),
    };
  }

  const endpoint = String(apiBaseUrl || '').trim();
  let url;
  try { url = new URL(endpoint); } catch { /* The connection form validates the URL. */ }
  const host = url && ['http:', 'https:'].includes(url.protocol) && url.host;
  if (apiProvider === 'local') {
    if (inferencePolicyFor({ agentId, apiProvider, inferencePolicy })) {
      return onDeviceVerified
        ? { label: t('route.onDeviceLabel'), detail: t('route.onDeviceDetail') }
        : { label: t('route.onDeviceOnlyLabel'), detail: t('route.onDeviceOnlyDetail') };
    }
    const loopback = !endpoint || ['localhost', '127.0.0.1', '[::1]'].includes(url?.hostname);
    const label = loopback ? t('route.localEndpointLabel') : t('route.customEndpointLabel');
    const target = host || (loopback ? t('route.localServerFallback') : t('route.enteredEndpointFallback'));
    return {
      label,
      detail: t('route.localEndpointDetail', { target }),
    };
  }
  if (endpoint) {
    return {
      label: t('route.customEndpointLabel'),
      detail: t('route.customEndpointDetail', { target: host || t('route.enteredEndpointFallback') }),
    };
  }

  const name = translateApiProviderLabel(apiProvider, API_PROVIDER_LABELS[apiProvider] || t('route.selectedProviderFallback'));
  return { label: t('route.providerCloudLabel', { name }), detail: t('route.providerCloudDetail', { name }) };
}

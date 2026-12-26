import { companionFetch, CompanionConnectionError } from './companion-client.js';
import { t } from './shared/i18n.js';

export async function discoverLocalModels({ serverUrl, baseUrl = '', apiKey = '', inferencePolicy, signal }) {
  const timeout = AbortSignal.timeout(8_000);
  let response;
  try {
    response = await companionFetch(serverUrl, '/api/models/local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl, apiKey, inferencePolicy }),
      credentials: 'omit',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted || error instanceof CompanionConnectionError) throw error;
    throw new Error(timeout.aborted ? t('localModels.timeout') : t('localModels.unreachable'));
  }
  if (response.status === 404) {
    throw new Error(t('localModels.unsupported'));
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(result?.error || t('localModels.unavailable'));
  }
  if (!Array.isArray(result?.models)) {
    throw new Error(t('localModels.invalid'));
  }
  return result.models;
}

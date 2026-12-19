import { companionFetch, CompanionConnectionError } from './companion-client.js';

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
    throw new Error(timeout.aborted
      ? 'Model discovery timed out.'
      : 'Could not reach the companion to load models.');
  }
  if (response.status === 404) {
    throw new Error('Update the companion to load local models.');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(result?.error || 'The local model list is unavailable.');
  }
  if (!Array.isArray(result?.models)) {
    throw new Error('The companion returned an invalid model list.');
  }
  return result.models;
}

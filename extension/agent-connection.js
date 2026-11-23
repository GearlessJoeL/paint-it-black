import { normalizeServerUrl } from './settings-store.js';

export async function testAgentConnection({ serverUrl, signal, ...selection }) {
  const timeout = AbortSignal.timeout(55_000);
  let response;
  try {
    response = await fetch(`${normalizeServerUrl(serverUrl)}/api/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(selection),
      credentials: 'omit',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(timeout.aborted
      ? 'The connection test timed out.'
      : 'Could not reach the companion to test the connection.');
  }
  if (response.status === 404) throw new Error('Update the companion to test the selected connection.');
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) {
    throw new Error(result?.error || 'The selected backend did not pass the connection test.');
  }
}

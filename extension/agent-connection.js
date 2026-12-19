import { companionFetch, CompanionConnectionError } from './companion-client.js';

export async function testAgentConnection({ serverUrl, signal, ...selection }) {
  const slowReasoning = selection.agentId === 'antigravity' && /^(xhigh|max)$/i.test(selection.effort);
  const timeout = AbortSignal.timeout(slowReasoning ? 85_000 : 55_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  let result;
  try {
    response = await companionFetch(serverUrl, '/api/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(selection),
      credentials: 'omit',
      redirect: 'error',
      signal: requestSignal,
    });
    if (response.status !== 404) result = await response.json().catch(() => null);
    requestSignal.throwIfAborted();
  } catch (error) {
    if (signal?.aborted || error instanceof CompanionConnectionError) throw error;
    throw new Error(timeout.aborted
      ? 'The connection test timed out. Check that the selected backend is responding, then try again.'
      : 'Could not reach the companion. Check the companion URL and make sure it is running.');
  }
  if (response.status === 404) {
    throw new Error('This companion does not support connection tests. Update and restart it, then try again.');
  }
  if (!response.ok || result?.ok !== true) {
    const message = !response.ok && typeof result?.error === 'string' ? result.error.trim() : '';
    throw new Error(message || 'The companion returned an unexpected response. Check its URL, then restart it and try again.');
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { companionFetch, pairCompanion } from '../../extension/companion-client.js';

const ORIGIN = 'http://127.0.0.1:8787';

function setupMocks(t, { reply, nativeResponse } = {}) {
  const records = {};
  const requests = [];
  let nativePairs = 0;
  const oldChrome = globalThis.chrome;
  const oldFetch = globalThis.fetch;
  t.after(() => {
    globalThis.chrome = oldChrome;
    globalThis.fetch = oldFetch;
  });
  globalThis.chrome = {
    runtime: { sendMessage: async () => {
      nativePairs += 1;
      if (nativeResponse) return nativeResponse;
      const expiresAt = Date.now() + 60_000;
      const token = `${expiresAt}.${String(nativePairs).padStart(24, 'x')}.${'b'.repeat(43)}`;
      return { ok: true, origin: ORIGIN, protocolVersion: 1, apiMajor: 1, expiresAt, token };
    } },
    storage: { session: {
      get: async (key) => ({ [key]: records[key] }),
      set: async (next) => Object.assign(records, next),
    } },
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return reply?.(url, options, nativePairs) || new Response('{}', { headers: { 'X-Paint-It-Black-API': '1' } });
  };
  return { requests, pairCount: () => nativePairs };
}

test('the extension refuses old Native Messaging replies and cross-origin companion requests', async (t) => {
  const { requests } = setupMocks(t, { nativeResponse: { ok: true, ready: true } });
  await assert.rejects(pairCompanion(ORIGIN), { code: 'COMPANION_UPDATE_REQUIRED' });
  await assert.rejects(companionFetch(ORIGIN, 'https://outside.example.test/api/history'), { code: 'COMPANION_ORIGIN_MISMATCH' });
  assert.deepEqual(requests, []);
});

test('a stale grant refreshes before the extension sends the write', async (t) => {
  const { requests, pairCount } = setupMocks(t, {
    reply: (url, _options, pairs) => url.endsWith('/pair/session') && pairs === 1
      ? new Response('{}', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } }) : null,
  });
  const response = await companionFetch(ORIGIN, '/api/tailor', { method: 'POST', body: 'synthetic resume' });
  assert.equal(response.status, 200);
  assert.equal(pairCount(), 2);
  assert.deepEqual(requests.map(({ url }) => new URL(url).pathname), ['/api/pair/session', '/api/pair/session', '/api/tailor']);
  assert.equal(requests[0].options.body, undefined);
  assert.equal(requests[1].options.body, undefined);
  assert.equal(requests[2].options.body, 'synthetic resume');
  assert.equal(requests[2].options.redirect, 'error');
});

test('an old server at the paired address never receives the body', async (t) => {
  const { requests } = setupMocks(t, { reply: () => new Response('{}') });
  await assert.rejects(companionFetch(ORIGIN, '/api/tailor', { method: 'POST', body: 'private' }),
    { code: 'COMPANION_UPDATE_REQUIRED' });
  assert.deepEqual(requests.map(({ url }) => new URL(url).pathname), ['/api/pair/session']);
  assert.equal(requests[0].options.body, undefined);
});

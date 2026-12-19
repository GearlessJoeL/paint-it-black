import { normalizeServerUrl } from './settings-store.js';

const PROTOCOL_VERSION = 1;
const API_MAJOR = 1;
const SESSION_KEY_PREFIX = 'companionPairing:';
const pendingPairs = new Map();
const errors = {
  COMPANION_UNAVAILABLE: 'Start the local companion, then retry.',
  COMPANION_UPDATE_REQUIRED: 'Update the companion with setup, reload the extension, then retry.',
  COMPANION_PAIRING_REQUIRED: 'Run companion setup again or pair with a local code.',
  COMPANION_ORIGIN_MISMATCH: 'Use the loopback address and port of the installed companion.',
};

export class CompanionConnectionError extends Error {
  constructor(code, message) {
    super(message || errors[code] || errors.COMPANION_UNAVAILABLE);
    this.name = 'CompanionConnectionError';
    this.code = code;
  }
}

export function companionOrigin(serverUrl) {
  try {
    const url = new URL(normalizeServerUrl(serverUrl));
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* Use the same guidance as other invalid addresses. */ }
  throw new CompanionConnectionError('COMPANION_ORIGIN_MISMATCH');
}

function companionResource(origin, resource) {
  let url;
  try { url = new URL(resource, origin); } catch { /* The same error covers malformed paths. */ }
  if (url?.origin !== origin || url.username || url.password || url.hash || !url.pathname.startsWith('/api/')) {
    throw new CompanionConnectionError('COMPANION_ORIGIN_MISMATCH');
  }
  return url.href;
}

function validGrant(grant, origin) {
  return grant?.origin === origin && grant.protocolVersion === PROTOCOL_VERSION && grant.apiMajor === API_MAJOR &&
    typeof grant.token === 'string' && /^\d{13}\.[\w-]{24}\.[\w-]{43}$/.test(grant.token) &&
    Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now() + 5_000;
}

async function storedGrant(origin) {
  const key = SESSION_KEY_PREFIX + origin;
  const record = (await chrome.storage.session.get(key))[key];
  return validGrant(record, origin) ? record : null;
}

async function cacheGrant(grant) {
  await chrome.storage.session.set({ [SESSION_KEY_PREFIX + grant.origin]: grant });
  return grant;
}

function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function requestNativeGrant(origin) {
  let pair;
  try {
    pair = await chrome.runtime.sendMessage({ type: 'PAIR_COMPANION', origin, protocolVersion: PROTOCOL_VERSION });
  } catch {
    throw new CompanionConnectionError('COMPANION_PAIRING_REQUIRED');
  }
  if (!pair?.ok) throw new CompanionConnectionError(Object.hasOwn(errors, pair?.code) ? pair.code : 'COMPANION_PAIRING_REQUIRED');
  if (!validGrant(pair, origin)) throw new CompanionConnectionError('COMPANION_UPDATE_REQUIRED');
  return cacheGrant(pair);
}

async function getGrant(origin, { rejectToken, force = false, signal } = {}) {
  signal?.throwIfAborted();
  const cached = await storedGrant(origin);
  signal?.throwIfAborted();
  if (cached && (rejectToken ? cached.token !== rejectToken : !force)) return cached;
  if (!pendingPairs.has(origin)) {
    const work = requestNativeGrant(origin).finally(() => pendingPairs.delete(origin));
    pendingPairs.set(origin, work);
  }
  return abortable(pendingPairs.get(origin), signal);
}

function pairingStatus({ origin, protocolVersion, apiMajor }) {
  return { origin, protocolVersion, apiMajor };
}

export async function pairCompanion(serverUrl, options) {
  return pairingStatus(await getGrant(companionOrigin(serverUrl), options));
}

export async function pairCompanionWithCode(serverUrl, code, { signal } = {}) {
  const origin = companionOrigin(serverUrl);
  if (!/^[\w-]{24}$/.test(code)) {
    throw new CompanionConnectionError('COMPANION_PAIRING_REQUIRED', 'Enter the code printed by the local companion.');
  }
  let response;
  try {
    response = await fetch(`${origin}/api/pair/redeem`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
    });
  } catch {
    signal?.throwIfAborted();
    throw new CompanionConnectionError('COMPANION_UNAVAILABLE');
  }
  if (response.status === 404) throw new CompanionConnectionError('COMPANION_UPDATE_REQUIRED');
  if (!response.ok) {
    throw new CompanionConnectionError('COMPANION_PAIRING_REQUIRED', 'The code is invalid, expired, or already used. Generate a new local code.');
  }
  const grant = await response.json().catch(() => null);
  if (!validGrant(grant, origin)) throw new CompanionConnectionError('COMPANION_UPDATE_REQUIRED');
  return pairingStatus(await cacheGrant(grant));
}

export async function companionFetch(serverUrl, resource, options = {}) {
  const origin = companionOrigin(serverUrl);
  const url = companionResource(origin, resource);
  const { signal } = options;
  const request = (grant, address = url, requestOptions = options) => {
    const headers = new Headers(requestOptions.headers);
    headers.set('Authorization', `Bearer ${grant.token}`);
    return fetch(address, { ...requestOptions, headers, redirect: 'error', credentials: 'omit', cache: 'no-store' });
  };
  const missingGrant = (response) => response.status === 401 && response.headers.get('www-authenticate') === 'Bearer';
  const verifyVersion = async (response) => {
    if (response.headers.get('x-paint-it-black-api') === String(API_MAJOR)) return response;
    await response.body?.cancel();
    throw new CompanionConnectionError('COMPANION_UPDATE_REQUIRED');
  };
  let grant = await getGrant(origin, { signal });
  if (!['GET', 'HEAD'].includes(String(options.method || 'GET').toUpperCase())) {
    // Check for an older server before sending a write with a cached grant.
    const probe = () => request(grant, `${origin}/api/pair/session`, { signal });
    let status = await probe();
    if (missingGrant(status)) {
      await status.body?.cancel();
      grant = await getGrant(origin, { rejectToken: grant.token, signal });
      status = await probe();
    }
    await verifyVersion(status);
    await status.body?.cancel();
  }
  const response = await request(grant);
  if (!missingGrant(response)) return verifyVersion(response);
  await response.body?.cancel();
  // This challenge is sent before routing or consuming the original body.
  const renewed = await getGrant(origin, { rejectToken: grant.token, signal });
  return verifyVersion(await request(renewed));
}

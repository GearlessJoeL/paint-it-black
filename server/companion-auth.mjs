import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PAIRING_PROTOCOL = 1;
export const COMPANION_API_MAJOR = 1;
export const PAIRING_NONCE_HEADER = 'x-paint-it-black-pairing-nonce';
export const PAIRING_PROOF_HEADER = 'x-paint-it-black-pairing-proof';
export const INTEGRATION_SCOPES = Object.freeze([
  'tailor:write', 'runs:read', 'resumes:list', 'pdf:read', 'context:read', 'contact:read',
]);
export const DEFAULT_INTEGRATION_SCOPES = Object.freeze([
  'tailor:write', 'runs:read', 'resumes:list', 'pdf:read', 'context:read',
]);
const INTEGRATION_SCOPE_SET = new Set(INTEGRATION_SCOPES);
const INTEGRATION_TOKEN_RE = /^Bearer (pib_int_([a-f0-9]{16})_([\w-]{43}))$/;
const GRANT_TTL_MS = 15 * 60_000;
const CODE_TTL_MS = 5 * 60_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const extensionId = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
  .slice(0, 32).replace(/./g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
export const COMPANION_EXTENSION_ORIGIN = `chrome-extension://${extensionId}`;

export function loopbackOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* The caller reports an invalid companion address. */ }
  return null;
}

function pairingDirectory(dataDir) {
  return path.join(dataDir, '.companion-pairing');
}

function ownerOnly(info, isExpected, concealedPath) {
  if (!isExpected || (info.mode & 0o077) ||
      (typeof process.getuid === 'function' && info.uid !== process.getuid())) {
    throw new Error(`Check the owner and permissions of the companion ${concealedPath}.`);
  }
}

function privateDirectory(dataDir, create = false) {
  const directory = pairingDirectory(dataDir);
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  ownerOnly(info, info.isDirectory(), 'pairing directory');
  return directory;
}

function readPrivateFile(filename, maxBytes = 1024) {
  const handle = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const info = fs.fstatSync(handle);
    ownerOnly(info, info.isFile() && info.size <= maxBytes, 'pairing file');
    return fs.readFileSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function writePrivateJsonAtomic(directory, filename, value) {
  const target = path.join(directory, filename);
  const temporary = path.join(directory, `.${filename}-${randomBytes(12).toString('hex')}`);
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, target); }
  finally { fs.rmSync(temporary, { force: true }); }
  return target;
}

function integrationTokensPath(dataDir) {
  return path.join(pairingDirectory(dataDir), 'integration-tokens.json');
}

function normalizeIntegrationScopes(scopes) {
  const list = Array.isArray(scopes) ? scopes : DEFAULT_INTEGRATION_SCOPES;
  const unique = [...new Set(list.map((scope) => String(scope || '').trim()).filter(Boolean))];
  if (!unique.length) throw new Error('Specify at least one valid integration scope.');
  for (const scope of unique) {
    if (!INTEGRATION_SCOPE_SET.has(scope)) throw new Error(`Unknown integration scope "${scope}".`);
  }
  return unique;
}

function readIntegrationTokenStore(dataDir) {
  if (!dataDir) return { version: 1, tokens: [] };
  const file = integrationTokensPath(dataDir);
  try {
    privateDirectory(dataDir, false);
    const parsed = JSON.parse(readPrivateFile(file, 64 * 1024).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tokens)) return { version: 1, tokens: [] };
    return { version: 1, tokens: parsed.tokens };
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, tokens: [] };
    throw error;
  }
}

export function createIntegrationToken({ dataDir, label = 'default', scopes = DEFAULT_INTEGRATION_SCOPES } = {}) {
  if (!dataDir) throw new Error('Companion dataDir is required to create an integration token.');
  const normalizedScopes = normalizeIntegrationScopes(scopes);
  const cleanLabel = String(label || 'default').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) || 'default';
  const directory = privateDirectory(dataDir, true);
  const store = readIntegrationTokenStore(dataDir);
  const id = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(secret).digest('base64url');
  const createdAt = new Date().toISOString();
  const record = { id, label: cleanLabel, scopes: normalizedScopes, digest, createdAt, revokedAt: null };
  store.tokens.push(record);
  writePrivateJsonAtomic(directory, 'integration-tokens.json', store);
  return {
    token: `pib_int_${id}_${secret}`,
    id,
    label: cleanLabel,
    scopes: normalizedScopes,
    createdAt,
  };
}

export function listIntegrationTokens({ dataDir } = {}) {
  const store = readIntegrationTokenStore(dataDir);
  return store.tokens.map(({ id, label, scopes, createdAt, revokedAt }) => ({
    id, label, scopes: Array.isArray(scopes) ? [...scopes] : [], createdAt, revokedAt: revokedAt || null,
    active: !revokedAt,
  }));
}

export function revokeIntegrationToken({ dataDir, id } = {}) {
  if (!dataDir || !/^[a-f0-9]{16}$/.test(String(id || ''))) return false;
  const directory = privateDirectory(dataDir, true);
  const store = readIntegrationTokenStore(dataDir);
  const target = store.tokens.find((entry) => entry.id === id && !entry.revokedAt);
  if (!target) return false;
  target.revokedAt = new Date().toISOString();
  writePrivateJsonAtomic(directory, 'integration-tokens.json', store);
  return true;
}

export function rotateIntegrationTokens({ dataDir, label = 'default', scopes = DEFAULT_INTEGRATION_SCOPES } = {}) {
  if (!dataDir) throw new Error('Companion dataDir is required to rotate integration tokens.');
  const normalizedScopes = normalizeIntegrationScopes(scopes);
  const cleanLabel = String(label || 'default').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) || 'default';
  const directory = privateDirectory(dataDir, true);
  const store = readIntegrationTokenStore(dataDir);
  const now = new Date().toISOString();
  let revokedCount = 0;
  for (const entry of store.tokens) {
    if (!entry.revokedAt) {
      entry.revokedAt = now;
      revokedCount += 1;
    }
  }
  const id = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(secret).digest('base64url');
  store.tokens.push({ id, label: cleanLabel, scopes: normalizedScopes, digest, createdAt: now, revokedAt: null });
  writePrivateJsonAtomic(directory, 'integration-tokens.json', store);
  return {
    token: `pib_int_${id}_${secret}`,
    id,
    label: cleanLabel,
    scopes: normalizedScopes,
    createdAt: now,
    revokedCount,
  };
}

export function clearIntegrationTokens({ dataDir } = {}) {
  if (!dataDir) return 0;
  const store = readIntegrationTokenStore(dataDir);
  const now = new Date().toISOString();
  let revokedCount = 0;
  for (const entry of store.tokens) {
    if (!entry.revokedAt) {
      entry.revokedAt = now;
      revokedCount += 1;
    }
  }
  if (revokedCount > 0 || fs.existsSync(integrationTokensPath(dataDir))) {
    const directory = privateDirectory(dataDir, true);
    writePrivateJsonAtomic(directory, 'integration-tokens.json', store);
  }
  return revokedCount;
}

function installationKey(dataDir, initialize = false) {
  const directory = privateDirectory(dataDir, initialize);
  const filename = path.join(directory, 'installation-key');
  if (initialize && !fs.existsSync(filename)) {
    const temporary = path.join(directory, `.key-${randomBytes(12).toString('hex')}`);
    fs.writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: 'wx' });
    try { fs.linkSync(temporary, filename); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  const key = readPrivateFile(filename);
  if (key.length !== 32) throw new Error('The companion installation key is invalid. Run setup again.');
  return key;
}

function sign(key, purpose, ...values) {
  return createHmac('sha256', key).update(JSON.stringify([purpose, ...values])).digest('base64url');
}

function sameSecret(left, right) {
  if (typeof right !== 'string' || left.length !== right.length) return false;
  const expected = Buffer.from(left);
  const received = Buffer.from(right);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function grant(key, origin, now = Date.now()) {
  const expiresAt = now + GRANT_TTL_MS;
  const nonce = randomBytes(18).toString('base64url');
  return {
    ok: true, origin, protocolVersion: PAIRING_PROTOCOL, apiMajor: COMPANION_API_MAJOR, expiresAt,
    token: `${expiresAt}.${nonce}.${sign(key, 'request', origin, expiresAt, nonce)}`,
  };
}

export function createCompanionAuth({ dataDir, secret } = {}) {
  let key = secret;
  const getKey = () => (key ||= installationKey(dataDir, true));
  let tokenCache = { key: null, tokens: [] };

  function loadTokensLive() {
    if (!dataDir) return [];
    const file = integrationTokensPath(dataDir);
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') {
        tokenCache = { key: null, tokens: [] };
        return [];
      }
      return [];
    }
    const cacheKey = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (tokenCache.key === cacheKey) return tokenCache.tokens;
    try {
      const store = readIntegrationTokenStore(dataDir);
      tokenCache = { key: cacheKey, tokens: store.tokens };
      return store.tokens;
    } catch {
      tokenCache = { key: null, tokens: [] };
      return [];
    }
  }

  return {
    originAllowed: (origin) => !origin || origin === COMPANION_EXTENSION_ORIGIN,
    issueGrant: (origin) => grant(getKey(), origin),
    requestOrigin(req) {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.localAddress)) return null;
      const host = req.headers.host;
      if (typeof host !== 'string' || /[/?#@\s]/.test(host)) return null;
      const origin = loopbackOrigin(`http://${host}`);
      if (!origin || Number(new URL(origin).port || 80) !== req.socket.localPort) return null;
      return origin;
    },
    proof(origin, nonce) {
      if (!/^[\w-]{24}$/.test(nonce || '')) return null;
      return sign(getKey(), 'pairing-proof', origin, PAIRING_PROTOCOL, COMPANION_API_MAJOR, nonce);
    },
    verify(req, origin) {
      const match = /^Bearer (\d{13})\.([\w-]{24})\.([\w-]{43})$/.exec(req.headers.authorization || '');
      if (!match) return false;
      const expiresAt = Number(match[1]);
      const now = Date.now();
      if (expiresAt <= now || expiresAt > now + GRANT_TTL_MS) return false;
      return sameSecret(sign(getKey(), 'request', origin, expiresAt, match[2]), match[3]);
    },
    verifyIntegration(req, origin) {
      if (!origin || req.headers.origin) return null;
      const match = INTEGRATION_TOKEN_RE.exec(req.headers.authorization || '');
      if (!match) return null;
      const [, , id, secretValue] = match;
      const tokens = loadTokensLive();
      const entry = tokens.find((item) => item && item.id === id && !item.revokedAt && typeof item.digest === 'string');
      if (!entry) return null;
      const receivedDigest = createHash('sha256').update(secretValue).digest('base64url');
      if (!sameSecret(entry.digest, receivedDigest)) return null;
      const scopes = new Set((Array.isArray(entry.scopes) ? entry.scopes : []).filter((scope) => INTEGRATION_SCOPE_SET.has(scope)));
      return { tokenId: entry.id, label: entry.label || 'default', scopes };
    },
    redeem(origin, code) {
      const requestOrigin = loopbackOrigin(origin);
      if (!requestOrigin || !/^[\w-]{24}$/.test(code || '')) return null;
      let filename;
      let pending;
      try {
        filename = path.join(privateDirectory(dataDir), 'manual-code.json');
        pending = JSON.parse(readPrivateFile(filename).toString('utf8'));
      } catch { return null; }
      const codeOrigin = loopbackOrigin(pending?.origin);
      if (!codeOrigin || new URL(codeOrigin).port !== new URL(requestOrigin).port ||
          !Number.isFinite(pending.expiresAt) || pending.expiresAt <= Date.now() ||
          !sameSecret(createHash('sha256').update(code).digest('base64url'), pending.digest)) return null;
      try { fs.unlinkSync(filename); } catch { return null; }
      return grant(getKey(), requestOrigin);
    },
  };
}

export function createManualPairingCode({ dataDir, origin }) {
  const codeOrigin = loopbackOrigin(origin);
  if (!codeOrigin) throw new Error('Use the configured HTTP loopback companion origin.');
  const code = randomBytes(18).toString('base64url');
  const directory = privateDirectory(dataDir, true);
  const temporary = path.join(directory, `.manual-${randomBytes(12).toString('hex')}`);
  const pending = { origin: codeOrigin, expiresAt: Date.now() + CODE_TTL_MS, digest: createHash('sha256').update(code).digest('base64url') };
  fs.writeFileSync(temporary, JSON.stringify(pending), { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, path.join(directory, 'manual-code.json')); }
  finally { fs.rmSync(temporary, { force: true }); }
  return code;
}

export async function pairInstalledCompanion({ dataDir, origin, signal }) {
  if (origin !== loopbackOrigin(origin)) throw new Error('Use the configured HTTP loopback companion origin.');
  const nonce = randomBytes(18).toString('base64url');
  const response = await fetch(`${origin}/api/ping`, {
    headers: { [PAIRING_NONCE_HEADER]: nonce }, redirect: 'error', signal,
  });
  await response.body?.cancel();
  let key;
  try { key = installationKey(dataDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!response.ok || !key || !sameSecret(
    sign(key, 'pairing-proof', origin, PAIRING_PROTOCOL, COMPANION_API_MAJOR, nonce),
    response.headers.get(PAIRING_PROOF_HEADER),
  )) {
    throw Object.assign(new Error('Update the companion and its launcher, then retry pairing.'), { code: 'COMPANION_UPDATE_REQUIRED' });
  }
  return grant(key, origin);
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PAIRING_PROTOCOL = 1;
export const COMPANION_API_MAJOR = 1;
export const PAIRING_NONCE_HEADER = 'x-paint-it-black-pairing-nonce';
export const PAIRING_PROOF_HEADER = 'x-paint-it-black-pairing-proof';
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

function readPrivateFile(filename) {
  const handle = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const info = fs.fstatSync(handle);
    ownerOnly(info, info.isFile() && info.size <= 1024, 'pairing file');
    return fs.readFileSync(handle);
  } finally {
    fs.closeSync(handle);
  }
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

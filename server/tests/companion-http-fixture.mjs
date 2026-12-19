import { randomBytes } from 'node:crypto';
import { COMPANION_EXTENSION_ORIGIN, createCompanionAuth } from '../companion-auth.mjs';
import { createCompanionServer as createServer } from '../index.mjs';

const companions = new Map();

export { COMPANION_EXTENSION_ORIGIN };

export function createCompanionServer(options) {
  const authenticator = createCompanionAuth({ secret: randomBytes(32) });
  const result = createServer({ ...options, authenticator });
  result.server.once('listening', () => {
    const { port } = result.server.address();
    companions.set(port, authenticator);
    result.server.once('close', () => companions.delete(port));
  });
  return result;
}

export function fetch(resource, options = {}) {
  const url = new URL(resource);
  const authenticator = companions.get(Number(url.port));
  const headers = new Headers(options.headers);
  if (authenticator && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${authenticator.issueGrant(url.origin).token}`);
  }
  return globalThis.fetch(url, { ...options, headers });
}

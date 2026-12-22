import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createCompanionServer } from '../index.mjs';
import { COMPANION_EXTENSION_ORIGIN, createManualPairingCode, pairInstalledCompanion } from '../companion-auth.mjs';

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-pairing-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const { server } = createCompanionServer({ config: { dataDir, resumeRepoDir: path.join(dataDir, 'resume') } });
  return { dataDir, origin: await listen(t, server) };
}

test('pairing protects archive reads, PDF, and mutations behind an exact extension origin and grant', async (t) => {
  const { dataDir, origin } = await fixture(t);
  const ping = await fetch(`${origin}/api/ping`);
  assert.deepEqual(await ping.json(), { ok: true });
  for (const route of ['/api/resumes', '/api/setup/resume/pdf', '/api/history', '/api/tailor']) {
    const request = route === '/api/tailor' ? { method: 'POST', body: '{}' } : {};
    const res = await fetch(`${origin}${route}`, request);
    assert.equal(res.status, 401, route);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await res.json()).code, 'COMPANION_PAIRING_REQUIRED');
  }
  const pairing = await pairInstalledCompanion({ dataDir, origin });
  assert.equal(pairing.protocolVersion, 1);
  assert.equal(pairing.apiMajor, 1);
  const authorization = `Bearer ${pairing.token}`;
  const paired = await fetch(`${origin}/api/setup/status`, {
    headers: { Authorization: authorization, Origin: COMPANION_EXTENSION_ORIGIN },
  });
  assert.equal(paired.status, 200);
  assert.equal(paired.headers.get('Access-Control-Allow-Origin'), COMPANION_EXTENSION_ORIGIN);
  assert.equal((await paired.json()).resumeConfigured, false);

  const wrongOrigin = await fetch(`${origin}/api/resumes`, {
    headers: { Authorization: authorization, Origin: 'chrome-extension://aaaaaaaabbbbbbbbccccccccdddddddd' },
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.headers.get('Access-Control-Allow-Origin'), null);

  const alias = await new Promise((resolve, reject) => {
    const req = http.get(`${origin}/api/resumes`, {
      headers: { Authorization: authorization, Host: new URL(origin).host.replace('127.0.0.1', 'localhost') },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
  });
  assert.equal(alias, 401);
});

test('the local terminal code is scoped to a loopback port and redeemed once', async (t) => {
  const { dataDir, origin } = await fixture(t);
  assert.throws(() => createManualPairingCode({ dataDir, origin: 'https://example.test' }), /loopback/);
  const code = createManualPairingCode({ dataDir, origin });
  const redeem = (value) => fetch(`${origin}/api/pair/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
    body: JSON.stringify({ code: value }),
  });
  assert.equal((await redeem('x'.repeat(24))).status, 401);
  const [first, second] = await Promise.all([redeem(code), redeem(code)]);
  const [accepted, rejected] = first.ok ? [first, second] : [second, first];
  assert.equal(accepted.status, 200);
  assert.equal(rejected.status, 401);
  const grant = await accepted.json();
  assert.equal(grant.origin, origin);
  assert.equal((await fetch(`${origin}/api/setup/status`, { headers: { Authorization: `Bearer ${grant.token}` } })).status, 200);
});

test('a terminal code accepts loopback aliases on its port and pins the grant to the redeeming origin', async (t) => {
  const { dataDir, origin } = await fixture(t);
  const second = createCompanionServer({ config: { dataDir, resumeRepoDir: path.join(dataDir, 'resume') } });
  const wrongPort = await listen(t, second.server);
  const code = createManualPairingCode({ dataDir, origin });
  const port = new URL(origin).port;
  const redeemAt = (address, value) => fetch(`${address}/api/pair/redeem`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
    body: JSON.stringify({ code: value }),
  });
  assert.equal((await redeemAt(wrongPort, code)).status, 401);

  function request(host, route, { body, token } = {}) {
    return new Promise((resolve, reject) => {
      const headers = { Host: `${host}:${port}`, Origin: COMPANION_EXTENSION_ORIGIN };
      if (body) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = `Bearer ${token}`;
      const req = http.request(origin + route, { method: body ? 'POST' : 'GET', headers }, async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  for (const host of ['localhost', '[::1]']) {
    const pairingCode = host === 'localhost' ? code : createManualPairingCode({ dataDir, origin });
    const body = JSON.stringify({ code: pairingCode });
    const paired = await request(host, '/api/pair/redeem', { body });
    assert.equal(paired.status, 200);
    assert.equal(paired.data.origin, `http://${host}:${port}`);
    const { token } = paired.data;
    assert.equal((await request(host, '/api/setup/status', { token })).status, 200);
    assert.equal((await request('127.0.0.1', '/api/setup/status', { token })).status, 401);
    assert.equal((await redeemAt(origin, pairingCode)).status, 401);
  }
});

test('a loopback service returning a generic ping cannot impersonate the installed companion', async (t) => {
  const { dataDir, origin } = await fixture(t);
  await pairInstalledCompanion({ dataDir, origin });
  const impostor = await listen(t, http.createServer((_req, res) => res.end('{"ok":true}')));
  await assert.rejects(pairInstalledCompanion({ dataDir, origin: impostor }), { code: 'COMPANION_UPDATE_REQUIRED' });
});

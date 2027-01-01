import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('npm run mcp writes only a JSON-RPC initialization response to stdout', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-mcp-launch-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const initialize = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'launch-test', version: '1.0.0' },
    },
  };
  const child = spawnSync('npm', ['run', 'mcp'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    // Keep caller credentials and npm settings (especially --silent) out of this check.
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PIB_INTEGRATION_TOKEN: `pib_int_${'a'.repeat(16)}_${'B'.repeat(43)}`,
    },
    input: JSON.stringify(initialize) + '\n',
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^\{[^\r\n]+\}\r?\n$/);
  const response = JSON.parse(child.stdout);
  assert.equal(response.jsonrpc, '2.0');
  assert.equal(response.id, initialize.id);
  assert.equal(response.result.serverInfo.name, 'paint-it-black');
});

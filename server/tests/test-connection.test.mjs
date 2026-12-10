import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { AntigravityCliAdapter } from '../agents/antigravity.mjs';
import { CodexCliAdapter } from '../agents/codex.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { COMPANION_EXTENSION_ORIGIN, createCompanionServer, fetch } from './companion-http-fixture.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function connectRoute(t, adapter) {
  const { server } = createCompanionServer({ registry: new AgentRegistry().register(adapter) });
  const companionUrl = await listen(t, server);
  return (settings, signal) => fetch(`${companionUrl}/api/test-connection`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
    body: JSON.stringify(settings),
    signal,
  });
}

test('test connection sends a short prompt to the selected endpoint and model without leaking failures', async (t) => {
  const requests = [];
  const modelUrl = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model, messages } = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: req.url, model, messages, key: req.headers.authorization });
    if (model === 'bad-key') {
      res.writeHead(401).end('Private authentication detail');
      return;
    }
    if (model === 'not-a-model') {
      res.writeHead(404).end('Private provider error');
      return;
    }
    if (model === 'redirect-test') {
      res.writeHead(307, { Location: '/should-not-visit' }).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
  }));
  const adapter = new DirectApiAdapter({ env: { LOCAL_API_KEY: 'private-environment-key' } });
  const connect = await connectRoute(t, adapter);
  const settings = {
    agentId: 'api', apiProvider: 'local', apiKey: 'draft-api-key', apiBaseUrl: modelUrl, model: 'draft-model',
  };
  const response = await connect({ ...settings, resume: 'private resume', jobDescription: 'private job posting' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].model, 'draft-model');
  assert.equal(requests[0].key, 'Bearer draft-api-key');
  assert.equal(requests[0].messages.length, 2);
  assert.match(requests[0].messages[1].content, /connection test/);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /private resume|private job posting|draft-api-key/);
  assert.equal(adapter.sessions.size, 0);

  for (const [model, expected] of [
    ['bad-key', /rejected the credentials/],
    ['not-a-model', /model or endpoint was unavailable/],
    ['redirect-test', /Could not reach the API endpoint/],
  ]) {
    const failed = await connect({ ...settings, model });
    assert.equal(failed.status, 400);
    const { error } = await failed.json();
    assert.match(error, expected);
    assert.doesNotMatch(error, /[Pp]rivate|draft-api-key|redirect-test/);
  }
  assert.equal(requests.length, 4);

  assert.equal((await connect({ ...settings, apiKey: '' })).status, 200);
  assert.equal(requests.at(-1).key, undefined);
});

test('the connection route forwards draft CLI settings, isolates files and cancels when Chrome disconnects', async (t) => {
  let entered;
  const whenEntered = new Promise((resolve) => { entered = resolve; });
  let cancelled;
  const whenCancelled = new Promise((resolve) => { cancelled = resolve; });
  const connect = await connectRoute(t, {
    id: 'claude',
    async runStructuredPrompt(settings) {
      entered(settings);
      return new Promise((resolve) => {
        settings.signal.addEventListener('abort', () => {
          cancelled();
          resolve({ data: { ok: true } });
        }, { once: true });
      });
    },
  });

  for (const invalid of [{ agentId: 'unknown' }, { agentId: 'claude', effort: '--invalid' }]) {
    const rejected = await connect(invalid);
    assert.equal(rejected.status, 400);
    assert.ok((await rejected.json()).error);
  }

  const controller = new AbortController();
  const response = connect({ agentId: 'claude', model: 'draft-claude', effort: 'high', apiKey: 'unused' }, controller.signal);
  const settings = await whenEntered;
  assert.equal(settings.connectionTest, true);
  assert.equal(settings.model, 'draft-claude');
  assert.equal(settings.effort, 'high');
  assert.equal(settings.apiConfig, undefined);
  assert.equal(settings.conversationId, undefined);
  assert.deepEqual(await fs.readdir(settings.cwd), []);
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await whenCancelled;
});

test('Codex connection test keeps its selected model while disabling configured tools and persistence', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-test-codex-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'codex');
  await fs.writeFile(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.join(' ') === 'mcp list --json -c features.plugins=false') {
  console.log(JSON.stringify([{ name: 'mock-server' }]));
} else {
  fs.readFileSync(0);
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ ok: true, args }));
}
`, { mode: 0o755 });

  const adapter = new CodexCliAdapter({ binaryPath: bin, env: process.env });
  const result = await adapter.runStructuredPrompt({
    prompt: 'test', model: 'selected-model', schema: {}, cwd: dir, connectionTest: true,
  });
  const { args } = result.data;
  assert.equal(args[args.indexOf('--model') + 1], 'selected-model');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  for (const flag of [
    '--ephemeral', 'approval_policy="never"', 'features.shell_tool=false', 'features.unified_exec=false',
    'features.plugins=false', 'features.hooks=false', 'mcp_servers.mock-server.enabled=false',
  ]) {
    assert.ok(args.includes(flag), flag);
  }
});

test('Antigravity connects with its selected effort using supported settings and blocks configured hooks', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-agy-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const binaryPath = path.join(home, 'agy');
  const invocation = path.join(home, 'invocation.json');
  const plugins = path.join(home, 'plugins.json');
  await fs.writeFile(plugins, '[]');
  await fs.writeFile(binaryPath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('gemini-4-hydrogen-xhigh  Gemini 4 Hydrogen (Extra High)');
} else if (args.join(' ') === 'plugin list --json') {
  console.log(fs.readFileSync(process.env.TEST_PLUGINS, 'utf8'));
} else {
  fs.writeFileSync(process.env.TEST_INVOCATION, JSON.stringify(args));
  const input = JSON.parse(fs.readFileSync(0, 'utf8').trim());
  if (input.event !== 'user' || !input.message?.content.includes('connection test')) throw new Error('Expected connection prompt on stdin');
  const model = args[args.indexOf('--model') + 1];
  const options = JSON.parse(args[args.indexOf('--settings') + 1]);
  if ('hooks' in options || model === 'incompatible-cli') {
    console.error('Error: --settings: unknown setting "hooks"; private settings output');
    process.exitCode = 1;
  } else {
    const result = { status: 'SUCCESS', structured_output: { ok: true } };
    if (model === 'missing-model') {
      result.status = 'ERROR';
      result.error = 'invalid model selection: private server path and key';
    }
    if (model === 'failed-exit') process.exitCode = 1;
    console.log(JSON.stringify({ event: 'result', result }));
  }
}
`, { mode: 0o755 });

  const adapter = new AntigravityCliAdapter({
    binaryPath,
    env: { ...process.env, HOME: home, TEST_INVOCATION: invocation, TEST_PLUGINS: plugins },
  });
  const connect = await connectRoute(t, adapter);
  const settings = { agentId: 'antigravity', model: 'gemini-4-hydrogen', effort: 'xhigh' };
  async function rejected(selection, expected) {
    const response = await connect(selection);
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.match(error, expected);
    assert.doesNotMatch(error, /private|missing-model|incompatible-cli|failed-exit/i);
  }

  const response = await connect(settings);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  const args = JSON.parse(await fs.readFile(invocation, 'utf8'));
  const options = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-hydrogen-xhigh');
  assert.equal(args[args.indexOf('--print-timeout') + 1], '75s');
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
  assert.ok(args.includes('--print='));
  assert.equal(args.some((arg) => arg.includes('connection test')), false);
  assert.ok(args.includes('--sandbox'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(options.toolPermission, 'strict');
  assert.ok(options.permissions.deny.includes('mcp(*)'));
  assert.equal(Object.hasOwn(options, 'hooks'), false);

  await rejected({ ...settings, model: 'incompatible-cli' }, /Update Paint It Black and Antigravity CLI/);
  await rejected({ ...settings, model: 'missing-model' }, /Reconnect to refresh the model list/);
  await rejected({ ...settings, model: 'failed-exit' }, /could not complete the test/);
  await fs.unlink(invocation);

  const hooksDir = path.join(home, '.gemini', 'config');
  await fs.mkdir(hooksDir, { recursive: true });
  const hookFile = path.join(hooksDir, 'hooks.json');
  await fs.writeFile(hookFile, JSON.stringify({ example: { SessionStart: [{ command: 'private' }] } }));
  await rejected(settings, /Turn them off in Antigravity’s Hooks panel/);
  await fs.writeFile(hookFile, JSON.stringify({ example: { enabled: false } }));
  await fs.writeFile(plugins, JSON.stringify([{ enabled: true, hooks: ['private'] }]));
  await rejected(settings, /Disable that plugin/);
  await assert.rejects(fs.access(invocation), { code: 'ENOENT' });
  await fs.writeFile(plugins, JSON.stringify([{ enabled: false, hooks: ['private'] }, { enabled: true }]));
  assert.equal((await connect(settings)).status, 200);
});

import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { COMPANION_EXTENSION_ORIGIN, createCompanionServer, fetch } from './companion-http-fixture.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

function json(res, body) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

test('the companion discovers local models from the selected endpoint with scoped authorization', async (t) => {
  const requests = [];
  const modelUrl = await listen(t, http.createServer((req, res) => {
    requests.push({ path: req.url, key: req.headers.authorization });
    if (req.url === '/redirect/models') {
      res.writeHead(302, { Location: '/v1/models' }).end();
      return;
    }
    if (req.url === '/invalid/models') {
      json(res, { models: [] });
      return;
    }
    if (req.url === '/auth/models') {
      res.writeHead(401).end('private error details');
      return;
    }
    json(res, { data: [{ id: 'user-installed:latest' }, {}, { id: 'user-installed:latest' }, { id: 'another-model' }] });
  }));
  const adapter = new DirectApiAdapter({ env: {
    LOCAL_API_BASE_URL: modelUrl, LOCAL_API_KEY: 'test-local-key', OPENAI_API_KEY: 'test-hosted-key',
  } });
  const registry = new AgentRegistry().register(adapter);
  const { server } = createCompanionServer({ registry });
  const companionUrl = await listen(t, server);
  const discover = (payload, origin = COMPANION_EXTENSION_ORIGIN) =>
    fetch(`${companionUrl}/api/models/local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(payload),
    });

  const response = await discover({});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { models: [
    { id: 'user-installed:latest', label: 'user-installed:latest' },
    { id: 'another-model', label: 'another-model' },
  ] });
  assert.deepEqual(requests[0], { path: '/v1/models', key: 'Bearer test-local-key' });

  const custom = await discover({ baseUrl: `${modelUrl}/proxy/v1/chat/completions/`, apiKey: 'chosen-key' });
  assert.equal(custom.status, 200);
  assert.deepEqual(requests.at(-1), { path: '/proxy/v1/models', key: 'Bearer chosen-key' });
  await custom.arrayBuffer();

  const secondUrl = await listen(t, http.createServer((req, res) => {
    requests.push({ path: req.url, key: req.headers.authorization });
    json(res, { data: [] });
  }));
  const empty = await discover({ baseUrl: secondUrl });
  assert.deepEqual(await empty.json(), { models: [] });
  assert.deepEqual(requests.at(-1), { path: '/v1/models', key: undefined });

  for (const [subpath, message] of [
    ['redirect', /Could not reach/], ['invalid', /invalid model list/], ['auth', /rejected the API key/],
  ]) {
    const failed = await discover({ baseUrl: `${modelUrl}/${subpath}` });
    assert.equal(failed.status, 400);
    assert.match((await failed.json()).error, message);
  }
  assert.equal(requests.filter(({ path }) => path === '/v1/models').length, 2);

  const rejected = await discover({ baseUrl: 'https://example.com/v1' });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /private IP address/);
  const forbidden = await discover({}, 'https://example.com');
  assert.equal(forbidden.status, 403);
  assert.deepEqual((await adapter.checkStatus()).providers.local.models, []);
});

test('local generation uses an explicit ID or the only advertised model', async (t) => {
  let modelIds = ['installed-model'];
  let lookups = 0;
  const modelUrl = await listen(t, http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      assert.equal(req.url, '/v1/models');
      lookups += 1;
      json(res, { data: modelIds.map((id) => ({ id })) });
      return;
    }
    assert.equal(req.url, '/v1/chat/completions');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    json(res, { choices: [{ message: { content: JSON.stringify({ model: body.model }) } }] });
  }));
  const adapter = new DirectApiAdapter({ env: {} });
  const run = (model = '') => adapter.runUnifiedTurn({
    prompt: 'test', schema: {}, model, apiConfig: { provider: 'local', baseUrl: modelUrl },
  });

  assert.deepEqual((await run()).data, { model: 'installed-model' });
  assert.equal(lookups, 1);
  assert.deepEqual((await run('manual-model')).data, { model: 'manual-model' });
  assert.equal(lookups, 1);
  modelIds.push('second-model');
  await assert.rejects(run(), /multiple models/);
  modelIds = [];
  await assert.rejects(run(), /no models/);
  await assert.rejects(adapter.runUnifiedTurn({
    prompt: 'test', schema: {}, apiConfig: { provider: 'local', baseUrl: 'https://example.com/v1' },
  }), /private IP address.*Enter a model ID/);
});

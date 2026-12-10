import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { runPrivateResumeModel } from '../agents/private-run.mjs';

async function modelServer(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const request = { resource: req.url, authorization: req.headers.authorization, body };
    requests.push(request);
    const { status = 200, headers = {}, json = {} } = respond(request, server.address().port);
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(json));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };
const inventory = { models: [
  { name: 'installed:latest', digest: 'a'.repeat(64), size: 1024 },
  { name: 'hosted', digest: 'b'.repeat(64), size: 1024, remote_host: 'https://cloud.example.test' },
] };

test('local-only verifies the running Ollama server and installed model before sending content', async (t) => {
  let disabled = true;
  let local = true;
  const { origin, requests } = await modelServer(t, ({ resource }) => ({ json: {
    '/api/status': { cloud: { disabled, source: 'env' } },
    '/api/tags': inventory,
    '/api/show': { details: { family: 'example' }, ...(!local ? { remote_model: 'upstream' } : {}) },
    '/api/chat': { message: { content: '{"ok":true}' }, done: true, prompt_eval_count: 5, eval_count: 1 },
  }[resource] }));
  const adapter = new DirectApiAdapter({ env: { PAINT_IT_BLACK_OLLAMA_ORIGIN: origin, LOCAL_API_KEY: 'never-send-this' } });
  const apiConfig = { provider: 'local', baseUrl: `${origin}/v1`, inferencePolicy: 'local-only', apiKey: 'ignored-when-local-only' };
  const options = { model: 'installed', schema, prompt: 'private fixture content', apiConfig };
  assert.deepEqual(await adapter.discoverLocalModels({ baseUrl: apiConfig.baseUrl, inferencePolicy: 'local-only' }),
    [{ id: 'installed:latest', label: 'installed:latest' }]);
  requests.length = 0;
  assert.deepEqual((await adapter.runStructuredPrompt(options)).data, { ok: true });
  assert.deepEqual(requests.map(({ resource }) => resource), ['/api/status', '/api/tags', '/api/show', '/api/chat']);
  assert.ok(requests.every(({ authorization }) => authorization === undefined));
  assert.doesNotMatch(JSON.stringify(requests.slice(0, -1)), /private fixture content/);
  assert.match(JSON.stringify(requests.at(-1).body), /private fixture content/);

  requests.length = 0;
  disabled = false;
  await assert.rejects(adapter.runStructuredPrompt(options), { code: 'LOCAL_INFERENCE_UNVERIFIED' });
  assert.deepEqual(requests.map(({ resource }) => resource), ['/api/status']);

  requests.length = 0;
  disabled = true;
  local = false;
  await assert.rejects(adapter.runStructuredPrompt(options), { code: 'LOCAL_INFERENCE_UNVERIFIED' });
  assert.deepEqual(requests.map(({ resource }) => resource), ['/api/status', '/api/tags', '/api/show']);

  requests.length = 0;
  await assert.rejects(adapter.runStructuredPrompt({ ...options, apiConfig: { ...apiConfig, baseUrl: 'https://hosted.example.test' } }),
    { code: 'LOCAL_INFERENCE_UNVERIFIED' });
  assert.deepEqual(requests, []);
});

test('local-only does not start a hosted CLI or fall back after a failed probe', async () => {
  let called = false;
  const agent = { id: 'codex', runStructuredPrompt: () => { called = true; } };
  await assert.rejects(runPrivateResumeModel(agent, { apiConfig: { inferencePolicy: 'local-only' }, prompt: 'private' }),
    { code: 'LOCAL_INFERENCE_UNVERIFIED' });
  assert.equal(called, false);
});

test('onboarding only offers a verified warm model that returns the synthetic structured answer', async (t) => {
  let warm = true;
  let compatible = true;
  const { origin, requests } = await modelServer(t, ({ resource }) => ({ json: {
    '/api/status': { cloud: { disabled: true, source: 'config' } },
    '/api/tags': inventory,
    '/api/ps': { models: warm ? [{ name: 'installed:latest', digest: 'a'.repeat(64) }] : [] },
    '/api/show': { details: { family: 'example' } },
    '/api/chat': { message: { content: compatible ? '{"ok":true}' : 'I cannot return JSON' } },
  }[resource] }));
  const adapter = new DirectApiAdapter({ env: { PAINT_IT_BLACK_OLLAMA_ORIGIN: origin } });
  assert.deepEqual(await adapter.checkOnDeviceAvailability(), { onDeviceVerified: true, ollamaOrigin: origin });
  assert.equal(requests.some(({ resource }) => resource === '/api/chat'), false);
  assert.equal((await adapter.checkOnDeviceAvailability({ warmCandidate: true })).warmModel, 'installed:latest');
  assert.equal(requests.at(-1).body.options.num_predict, 40);
  assert.equal(requests.at(-1).body.messages.length, 1);
  assert.match(requests.at(-1).body.messages[0].content, /synthetic connection test/);

  compatible = false;
  assert.equal((await adapter.checkOnDeviceAvailability({ warmCandidate: true })).warmModel, undefined);
  warm = false;
  requests.length = 0;
  assert.equal((await adapter.checkOnDeviceAvailability({ warmCandidate: true })).warmModel, undefined);
  assert.equal(requests.some(({ resource }) => resource === '/api/chat'), false);
});

test('ordinary inference never reuses environment credentials for another origin or follows redirects', async (t) => {
  const redirect = await modelServer(t, () => ({ json: { choices: [{ message: { content: '{"ok":true}' } }] } }));
  const endpoint = await modelServer(t, ({ resource }) => resource.startsWith('/redirect')
    ? { status: 307, headers: { Location: `${redirect.origin}/v1/chat/completions` } }
    : { json: { choices: [{ message: { content: '{"ok":true}' } }] } });
  const adapter = new DirectApiAdapter({ env: { LOCAL_API_BASE_URL: `${endpoint.origin}/v1`, LOCAL_API_KEY: 'scoped key' } });
  const request = { model: 'local', schema, prompt: 'synthetic', apiConfig: { provider: 'local' } };
  await adapter.runStructuredPrompt(request);
  assert.equal(endpoint.requests[0].authorization, 'Bearer scoped key');
  await assert.rejects(adapter.runStructuredPrompt({ ...request, apiConfig: { provider: 'local', baseUrl: `${endpoint.origin}/redirect` } }));
  assert.deepEqual(redirect.requests, []);
  await adapter.runStructuredPrompt({ ...request, apiConfig: { provider: 'local', baseUrl: redirect.origin } });
  assert.equal(redirect.requests[0].authorization, undefined);
});

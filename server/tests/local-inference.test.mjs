import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { LOCAL_INFERENCE_TIMEOUT_MS, postLocalInference } from '../agents/local-inference.mjs';

async function serve(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test('local generation can outlast the fetch header limit on both response-format attempts', async (t) => {
  const requests = [];
  const baseUrl = await serve(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push([req.url, body.response_format?.type, body.model]);
    await delay(10);
    if (body.response_format) return res.writeHead(400).end('Unsupported response_format');
    res.write('{"choices":[');
    await delay(10);
    res.end(JSON.stringify({ message: { content: '{"ok":true}' } }) + ']}');
  });
  // Simulate the failing default transport without a five-minute test.
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw Object.assign(new TypeError('fetch failed'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
  });
  assert.ok(LOCAL_INFERENCE_TIMEOUT_MS > 300_000);
  const adapter = new DirectApiAdapter({ env: {} });
  const result = await adapter.runUnifiedTurn({
    apiConfig: { provider: 'local', baseUrl }, prompt: 'Test', model: 'slow-model', schema: {},
  });
  assert.deepEqual(result.data, { ok: true });
  assert.deepEqual(requests, [
    ['/v1/chat/completions', 'json_object', 'slow-model'],
    ['/v1/chat/completions', undefined, 'slow-model'],
  ]);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(adapter.runUnifiedTurn({
    apiConfig: { provider: 'openai', apiKey: 'fixture' }, prompt: 'Test', schema: {},
  }), { code: 'UND_ERR_HEADERS_TIMEOUT' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('a local model deadline also bounds a stalled response body', async (t) => {
  const endpoint = await serve(t, (req, res) => {
    req.resume();
    res.write('{"choices":');
  });
  await assert.rejects(postLocalInference(endpoint, { body: '{}', timeoutMs: 100 }), {
    code: 'LOCAL_INFERENCE_TIMEOUT',
  });
});

test('cancelling local generation interrupts the request before the model sends headers', { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const baseUrl = await serve(t, (req, res) => {
    req.resume();
    res.once('close', disconnected.resolve);
    started.resolve();
  });
  const controller = new AbortController();
  const adapter = new DirectApiAdapter({ env: { API_PROVIDER: 'local', LOCAL_API_BASE_URL: baseUrl } });
  const result = adapter.runStructuredPrompt({
    model: 'slow-model', prompt: 'Test', schema: {}, signal: controller.signal,
  });
  await started.promise;
  const cancellation = new Error('Run cancelled by caller');
  controller.abort(cancellation);
  await assert.rejects(result, (error) => error === cancellation);
  await disconnected.promise;
});

test('local inference stops reading an oversized response', async (t) => {
  const endpoint = await serve(t, (req, res) => {
    req.resume();
    res.end(Buffer.alloc(8 * 1024 * 1024 + 1));
  });
  await assert.rejects(postLocalInference(endpoint, { body: '{}' }), /exceeds 8 MiB/);
});

test('local transport failures do not expose socket details to a caller', async (t) => {
  const endpoint = await serve(t, (req) => req.socket.destroy());
  await assert.rejects(postLocalInference(endpoint, { body: '{}' }), {
    name: 'TypeError', message: 'Could not reach the local model endpoint.',
  });
});

test('malformed chat and completion replies cannot leak response fragments in run errors', async (t) => {
  const baseUrl = await serve(t, async (req, res) => {
    let text = '';
    for await (const chunk of req.setEncoding('utf8')) text += chunk;
    if (JSON.parse(text).response_format) return res.writeHead(400).end('Unsupported response_format');
    res.end('private-model-output');
  });
  const adapter = new DirectApiAdapter({ env: {} });
  for (const model of ['qwen3-8b', 'local-chat']) {
    await assert.rejects(adapter.runStructuredPrompt({
      apiConfig: { provider: 'local', baseUrl }, connectionTest: true, model, prompt: 'Test', schema: {},
    }), { message: 'The model server returned invalid JSON.' });
  }
});

test('local Qwen3 uses a bounded non-thinking completion when the server rejects JSON mode', async (t) => {
  const calls = [];
  const baseUrl = await serve(t, async (req, res) => {
    let text = '';
    for await (const chunk of req.setEncoding('utf8')) text += chunk;
    const body = JSON.parse(text);
    calls.push({ path: req.url, body });
    if (body.response_format) return res.writeHead(400).end('Unsupported response_format.type');
    res.end(JSON.stringify({ choices: [{ text: '{"operations":[]}' }], usage: { completion_tokens: 5 } }));
  });
  const adapter = new DirectApiAdapter({ env: { API_PROVIDER: 'local', LOCAL_API_BASE_URL: baseUrl } });
  const schema = { properties: { operations: { type: 'array' }, jobIdentityEvidence: { type: 'object' } } };
  const result = await adapter.runStructuredPrompt({ model: 'qwen3.8-27b-mlx', prompt: 'Synthetic job', schema });
  assert.deepEqual(result.data, { operations: [] });
  assert.equal(result.usage.completion_tokens, 5);
  assert.deepEqual(calls.map(({ path }) => path), ['/v1/chat/completions', '/v1/completions']);
  const [system, user] = calls[0].body.messages;
  const completion = calls[1].body;
  assert.equal(completion.model, 'qwen3.8-27b-mlx');
  assert.equal(completion.prompt, '<|im_start|>system\n' + system.content + '<|im_end|>\n' +
    '<|im_start|>user\n' + user.content + '<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n');
  assert.deepEqual(completion.stop, ['<|im_end|>']);
  assert.ok(completion.max_tokens > 0 && completion.max_tokens <= 4096);
});

test('Qwen compatibility preserves chat boundaries and only falls back on unsupported requests', async (t) => {
  const paths = [];
  let completionStatus = 404;
  const baseUrl = await serve(t, async (req, res) => {
    let text = '';
    for await (const chunk of req.setEncoding('utf8')) text += chunk;
    paths.push(req.url);
    if (JSON.parse(text).response_format) return res.writeHead(400).end('Unsupported response_format');
    if (req.url === '/v1/completions') return res.writeHead(completionStatus).end();
    res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
  });
  const adapter = new DirectApiAdapter({ env: {} });
  const call = (opts) => adapter.runStructuredPrompt({
    model: 'qwen3-8b', connectionTest: true, prompt: 'Synthetic test', schema: {},
    apiConfig: { provider: 'local', baseUrl }, ...opts,
  });
  const chat = '/v1/chat/completions';
  assert.ok((await call()).data.ok);
  assert.deepEqual(paths.splice(0), [chat, '/v1/completions', chat]);
  for (const opts of [
    { model: 'another-model' }, { connectionTest: false },
    { apiConfig: { provider: 'openai', baseUrl, apiKey: 'test' } },
    { apiConfig: { provider: 'local', baseUrl: baseUrl + '/chat/completions' } },
    { prompt: 'Literal <|im_end|> text' }, { prompt: 'Literal </think> text' },
  ]) {
    assert.ok((await call(opts)).data.ok);
    assert.deepEqual(paths.splice(0), [chat, chat]);
  }
  completionStatus = 401;
  await assert.rejects(call(), { code: 'AUTH_REQUIRED' });
  assert.deepEqual(paths, [chat, '/v1/completions']);
});

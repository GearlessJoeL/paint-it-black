// Isolated loopback Companions use the fictional sample and simulated inference.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { createCompanionServer } from '../index.mjs';
import { createCompanionAuth, createIntegrationToken, INTEGRATION_SCOPES } from '../companion-auth.mjs';
import { loadConfig, saveIntegrationConfig } from '../config.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { DirectApiAdapter } from '../agents/api-key.mjs';

const cliPath = fileURLToPath(new URL('../../scripts/integration-cli.mjs', import.meta.url));
const tex = await fs.readFile(new URL('../../resume-sample/resume.tex', import.meta.url), 'utf8');
const pdf = await fs.readFile(new URL('../../resume-sample/resume.pdf', import.meta.url));
const digest = (data) => createHash('sha256').update(data).digest('hex');
const job = {
  companyName: 'Northline',
  jobTitle: 'Backend Engineer',
  jobDescription:
    'Company: Northline\nJob Title: Backend Engineer\nMaintain services using PostgreSQL and Python.',
};
const auto = { approvalMode: 'auto' };
const native = process.env.PAINT_REQUIRE_NATIVE_TEX === '1';

async function waitForEntry(entered) {
  await Promise.race([
    entered.promise,
    pause(5000, undefined, { ref: false }).then(() => assert.fail('Timed out waiting for the operation to start')),
  ]);
}

async function fixture(t, { policy = {}, source = tex, holdFirst = false, useNative = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pib-v1-probe-'));
  const dataDir = path.join(root, 'data');
  const resumeRepoDir = path.join(root, 'workspace');
  const config = { dataDir, resumeRepoDir, revisionsDir: path.join(root, 'revisions') };
  const master = path.join(resumeRepoDir, 'resume.tex');
  await fs.mkdir(resumeRepoDir);
  await fs.writeFile(master, source);
  const base = loadConfig(config);
  const update = (patch) => saveIntegrationConfig(base, patch);
  update({
    enabled: true,
    defaultAgentId: 'codex',
    allowedAgentIds: ['codex'],
    inferencePolicy: 'cli-only',
    allowUnattendedAuto: true,
    ...policy,
  });
  const registry = new AgentRegistry();
  let calls = 0;
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  registry.register({
    id: 'codex',
    label: 'Fictional adapter',
    checkStatus: async () => ({ id: 'codex', installed: true, authenticated: true }),
    async runUnifiedTurn({ prompt }) {
      if (++calls === 1 && holdFirst) {
        entered.resolve();
        await release.promise;
      }
      const { revision } = JSON.parse(prompt.split('Editable targets and candidate sources:\n')[1]);
      return {
        data: {
          companyName: job.companyName,
          jobTitle: job.jobTitle,
          baseRevision: revision,
          operations: [],
          matchedKeywords: ['PostgreSQL'],
          missingKeywords: ['Kafka'],
        },
      };
    },
  });
  const compiler = {
    status: async () => ({ ready: true }),
    compile: async () => ({
      ok: true,
      pdf,
      logSummary: { pageCount: 1, hasSevereOverfull: false, overfullHbox: [], overfullVbox: [] },
    }),
  };
  let instance, url, auth;
  async function start() {
    auth = createCompanionAuth({ dataDir });
    instance = createCompanionServer({
      config,
      registry,
      authenticator: auth,
      ...(useNative ? {} : { manualTexCompiler: compiler }),
    });
    await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + instance.server.address().port;
  }
  async function stop() {
    if (instance?.server.listening) await new Promise((resolve) => instance.server.close(resolve));
  }
  t.after(async () => {
    release.resolve();
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  await start();
  const token = createIntegrationToken({ dataDir }).token;
  const owner = () => auth.issueGrant(url).token;
  async function request(endpoint, body, credential = token) {
    const response = await fetch(url + endpoint, {
      headers: { Authorization: 'Bearer ' + credential, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    if (response.headers.get('content-type') === 'application/pdf') {
      return { http: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
    }
    return { http: response.status, ...(await response.json()) };
  }
  const post = (fields = {}, key = token) => request('/api/v1/tailor', { ...job, wait: true, ...fields }, key);
  const poll = (id) => request('/api/v1/runs/' + id);
  const decide = (id, choice) => request('/api/integration/approvals/' + id + '/' + choice, {}, owner());
  async function cli(...args) {
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      PAINT_IT_BLACK_DATA_DIR: dataDir,
      RESUME_REPO_DIR: resumeRepoDir,
      PORT: String(instance.server.address().port),
    };
    const { stdout } = await promisify(execFile)(process.execPath, [cliPath, ...args], { env });
    return JSON.parse(stdout);
  }
  async function done(id) {
    for (let i = 0; i < 200; i++) {
      const r = await poll(id);
      if (!['running', 'queued'].includes(r.state)) return r;
      await pause(30);
    }
    throw Error('Run did not settle');
  }
  return {
    dataDir,
    master,
    root,
    base,
    registry,
    update,
    request,
    post,
    poll,
    decide,
    cli,
    owner,
    start,
    stop,
    done,
    get service() {
      return instance.service;
    },
    calls: () => calls,
    entered,
    release,
  };
}

test('CLI owner approval publishes the exact reviewed bytes and a matching hash', async (t) => {
  const f = await fixture(t, { useNative: native });
  const { token: key, tokenId } = await f.cli('init', '--agent', 'codex', '--policy', 'cli-only');
  if (native) {
    const status = await f.service.renderer.status();
    assert.ok(status.ready, status.reason);
  }
  const pending = await f.post({}, key);
  assert.equal(pending.state, 'needs_review', JSON.stringify(pending.error));
  const list = await f.cli('approvals', 'list');
  assert.equal(list.items[0].approvalId, pending.approvalId);
  const preview = await f.request(list.items[0].previewPdfUrl, undefined, f.owner());
  assert.equal(preview.http, 200);
  await f.cli('approvals', 'approve', pending.approvalId);
  const ready = await f.request(pending.statusUrl, undefined, key);
  assert.equal(ready.state, 'ready');
  const download = await f.request(ready.artifact.pdfUrl, undefined, key);
  assert.equal(download.http, 200);
  assert.equal(digest(preview.bytes), ready.artifact.pdfSha256);
  assert.equal(digest(download.bytes), ready.artifact.pdfSha256);
  assert.equal(digest(await fs.readFile(ready.artifact.pdfPath)), ready.artifact.pdfSha256);
  assert.equal((await f.request(ready.artifact.contextUrl, undefined, key)).pdfSha256, ready.artifact.pdfSha256);
  await f.cli('revoke', tokenId);
  assert.equal((await f.request(pending.statusUrl, undefined, key)).http, 401);
});

test('local-only policy prevents a hosted CLI invocation', async (t) => {
  const f = await fixture(t, { policy: { inferencePolicy: 'local-only' } });
  const result = await f.post({ agentId: 'codex' });
  assert.equal(result.http, 403);
  assert.equal(result.code, 'POLICY_FORBIDDEN');
  assert.equal(f.calls(), 0);
});

test('local-only reaches verified Ollama and stops before sending a prompt if cloud access is enabled', async (t) => {
  const f = await fixture(t, {
    policy: { inferencePolicy: 'local-only', defaultAgentId: '', allowedAgentIds: ['api', 'codex'] },
  });
  const requests = [];
  let disabled = true;
  const ollama = http.createServer((req, res) => {
    requests.push(req.url);
    req.resume();
    const reply = {
      '/api/status': { cloud: { disabled, source: 'env' } },
      '/api/tags': { models: [{ name: 'fixture:latest', digest: 'a'.repeat(64), size: 1024 }] },
      '/api/show': { details: { family: 'example' } },
      '/api/chat': {
        done: true,
        message: {
          content: JSON.stringify({
            companyName: job.companyName,
            jobTitle: job.jobTitle,
            baseRevision: '0',
            operations: [],
            matchedKeywords: [],
            missingKeywords: [],
          }),
        },
      },
    }[req.url];
    res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => ollama.close(resolve)));
  const origin = 'http://127.0.0.1:' + ollama.address().port;
  f.registry.register(new DirectApiAdapter({ env: { PAINT_IT_BLACK_OLLAMA_ORIGIN: origin } }));
  const ready = await f.post({ ...auto, reuseExisting: false });
  assert.equal(ready.state, 'ready', JSON.stringify(ready.error));
  assert.deepEqual(requests, ['/api/status', '/api/tags', '/api/show', '/api/chat']);
  requests.length = 0;
  disabled = false;
  const failed = await f.post({ ...auto, reuseExisting: false });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error.code, 'LOCAL_INFERENCE_UNVERIFIED');
  assert.deepEqual(requests, ['/api/status']);
  assert.equal(f.calls(), 0);

  requests.length = 0;
  const health = async () => (await f.request('/api/v1/health')).defaultBackend;
  assert.deepEqual(await health(), { agentId: 'api', available: false });
  disabled = true;
  f.update({ defaultModel: 'not-installed' });
  assert.deepEqual(await health(), { agentId: 'api', available: false });
  f.update({ defaultModel: 'fixture' });
  assert.deepEqual(await health(), { agentId: 'api', available: true });
  assert.ok(requests.every((url) => ['/api/status', '/api/tags', '/api/show'].includes(url)));
});

test('integration health checks the configured local model without changing API authentication', async (t) => {
  const f = await fixture(t, {
    policy: { inferencePolicy: 'any', defaultAgentId: 'api', allowedAgentIds: ['api', 'codex'] },
  });
  const requests = [];
  let redirect = false;
  const endpoint = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    if (redirect) return res.writeHead(302, { Location: '/elsewhere' }).end();
    res.end(JSON.stringify({ data: [{ id: 'loaded-model' }] }));
  });
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => endpoint.listening && new Promise((resolve) => endpoint.close(resolve)));
  const env = {
    API_PROVIDER: 'local', LOCAL_API_BASE_URL: 'http://127.0.0.1:' + endpoint.address().port + '/custom/v1',
    API_MODEL: 'loaded-model',
  };
  const adapter = new DirectApiAdapter({ env });
  f.registry.register(adapter);
  const health = async () => {
    const result = await f.request('/api/v1/health');
    assert.equal(result.http, 200);
    assert.doesNotMatch(JSON.stringify(result), /127\.0\.0\.1|loaded-model|secret/);
    return result.defaultBackend;
  };
  assert.deepEqual(await health(), { agentId: 'api', available: true });
  assert.equal((await adapter.checkStatus()).authenticated, false);
  env.OPENAI_API_KEY = 'unrelated-secret';
  f.update({ defaultModel: 'missing-model' });
  assert.deepEqual(await health(), { agentId: 'api', available: false });
  f.update({ defaultModel: 'loaded-model' });
  env.LOCAL_API_KEY = 'local-secret';
  redirect = true;
  assert.deepEqual(await health(), { agentId: 'api', available: false });
  f.update({ inferencePolicy: 'cli-only', defaultAgentId: 'codex' });
  assert.deepEqual(await health(), { agentId: 'codex', available: true });
  assert.deepEqual(requests, [
    ['GET', '/custom/v1/models', undefined],
    ['GET', '/custom/v1/models', undefined],
    ['GET', '/custom/v1/models', 'Bearer local-secret'],
  ]);
  await new Promise((resolve) => endpoint.close(resolve));
  f.update({ inferencePolicy: 'any', defaultAgentId: 'api' });
  assert.deepEqual(await health(), { agentId: 'api', available: false });
});

test('automatic backend selection uses the requested local model or the sole advertised model', async (t) => {
  const f = await fixture(t, {
    policy: { inferencePolicy: 'any', defaultAgentId: '', allowedAgentIds: ['api'] },
  });
  let models = [];
  const invoked = [];
  const endpoint = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    invoked.push(JSON.parse(Buffer.concat(chunks)).model);
    const content = JSON.stringify({
      companyName: job.companyName, jobTitle: job.jobTitle, baseRevision: '0',
      operations: [], matchedKeywords: [], missingKeywords: [],
    });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => endpoint.close(resolve)));
  f.registry.register(new DirectApiAdapter({
    env: {}, apiDefaults: { provider: 'lmstudio', baseUrl: 'http://127.0.0.1:' + endpoint.address().port },
  }));
  const health = async () => (await f.request('/api/v1/health')).defaultBackend;
  assert.deepEqual(await health(), { agentId: null, available: false });
  models = ['first'];
  assert.deepEqual(await health(), { agentId: 'api', available: true });
  models.push('second');
  assert.deepEqual(await health(), { agentId: null, available: false });
  assert.equal((await f.post({})).code, 'NO_HEADLESS_BACKEND_CONFIGURED');
  assert.equal((await f.post({ model: 'second' })).state, 'needs_review');
  assert.deepEqual(invoked, ['second']);
  assert.equal(f.calls(), 0);
});

test('an owner disabling auto publication also stops queued requests from publishing unattended', async (t) => {
  const f = await fixture(t, { holdFirst: true });
  const first = await f.post({ ...auto, wait: false });
  assert.equal(first.http, 202);
  await waitForEntry(f.entered);
  const next = await f.post({ ...auto, wait: false, sourceUrl: 'https://example.test/two' });
  assert.equal(next.state, 'queued');
  f.update({ allowUnattendedAuto: false });
  f.release.resolve();
  for (const run of [first, next]) {
    const after = await f.done(run.runId);
    assert.equal(after.state, 'failed');
    assert.equal(after.error.code, 'UNATTENDED_AUTO_FORBIDDEN');
    assert.equal(after.artifact, null);
  }
  assert.equal(f.calls(), 1);
  assert.deepEqual((await f.request('/api/v1/resumes')).items, []);
});

test('revoking the submitting token blocks queued inference and in-flight publication', async (t) => {
  const f = await fixture(t, { holdFirst: true });
  const submitting = createIntegrationToken({ dataDir: f.dataDir, scopes: ['tailor:write'] });
  const first = await f.post({ ...auto, wait: false }, submitting.token);
  await waitForEntry(f.entered);
  const queued = await f.post({ ...auto, wait: false }, submitting.token);
  assert.equal(queued.state, 'queued');
  await f.cli('revoke', submitting.id);
  f.release.resolve();
  for (const run of [first, queued]) {
    const result = await f.done(run.runId);
    assert.equal(result.state, 'failed');
    assert.equal(result.error.code, 'INTEGRATION_AUTH_REQUIRED');
  }
  assert.equal(f.calls(), 1);
  assert.deepEqual((await f.request('/api/v1/resumes')).items, []);
});

test('the cache respects the supplied employer and job title used by generation', async (t) => {
  const f = await fixture(t);
  const first = await f.post({ ...auto, companyName: 'Eastline', jobTitle: 'Frontend Architect' });
  assert.equal(first.state, 'ready');
  assert.deepEqual([first.artifact.companyName, first.artifact.jobTitle], ['Eastline', 'Frontend Architect']);
  const second = await f.post(auto);
  assert.equal(second.state, 'ready');
  assert.equal(second.cached, false);
  assert.deepEqual([second.artifact.companyName, second.artifact.jobTitle], [job.companyName, job.jobTitle]);
});

test('an idempotency replay verifies the artifact just like GET run', async (t) => {
  const f = await fixture(t);
  const opts = { ...auto, idempotencyKey: 'fixture-replay' };
  const r = await f.post(opts);
  assert.equal(r.state, 'ready');
  await fs.appendFile(r.artifact.pdfPath, '\n% modified fixture');
  for (const result of [await f.poll(r.runId), await f.post(opts), await f.request(r.statusUrl + '/cancel', {})]) {
    assert.equal(result.http, 500);
    assert.equal(result.code, 'ARTIFACT_INTEGRITY_FAILED');
    assert.equal(result.artifact, undefined);
  }
});

test('concurrent duplicate submissions return the same run without missing-record errors', async (t) => {
  const f = await fixture(t);
  const results = await Promise.all(
    Array.from({ length: 12 }, () => f.post({ ...auto, idempotencyKey: 'fixture-concurrent' })),
  );
  assert.equal(f.calls(), 1);
  for (const result of results) {
    assert.equal(result.http, 200);
    assert.equal(result.state, 'ready');
    assert.ok(result.runId);
  }
  assert.equal(new Set(results.map((r) => r.runId)).size, 1);
});

test('a changed queued master cannot poison reuse of the original master', async (t) => {
  const f = await fixture(t, { holdFirst: true });
  const first = await f.post({ ...auto, wait: false });
  await waitForEntry(f.entered);
  const opts = { ...auto, sourceUrl: 'https://example.test/changed-master' };
  const queued = await f.post({ ...opts, wait: false });
  assert.equal(queued.state, 'queued');
  await fs.writeFile(f.master, tex.replaceAll('jane.doe@example.com', 'replacement@example.test'));
  f.release.resolve();
  for (const run of [first, queued]) {
    const result = await f.done(run.runId);
    assert.equal(result.state, 'failed');
    assert.equal(result.error.code, 'RESUME_VERSION_CONFLICT');
  }
  assert.equal(f.calls(), 1);
  await fs.writeFile(f.master, tex);
  const retry = await f.post(opts);
  assert.equal(retry.state, 'ready');
  assert.equal(retry.cached, false);
  const snapshot = await fs.readFile(retry.artifact.pdfPath.replace(/\.pdf$/, '.tex'), 'utf8');
  assert.equal(snapshot.includes('replacement@example.test'), false);
});

test('a context-only caller cannot read phone, reference contact or email from metadata', async (t) => {
  const source = tex
    .replace('+1 (202) 555-0142', '2025550142')
    .replace('\\end{document}', '\\section{References}\nMorgan Fictional, 2025550191\n\\end{document}');
  const f = await fixture(t, { source });
  const key = createIntegrationToken({ dataDir: f.dataDir, scopes: ['context:read'] }).token;
  const r = await f.post({
    ...auto,
    sourceUrl: 'https://example.test/role?id=123&email=jane.doe@example.com#2025550142',
  });
  assert.equal(r.state, 'ready');
  const ctx = await f.request(r.artifact.contextUrl, undefined, key);
  assert.equal(ctx.http, 200);
  assert.equal(ctx.contact, null);
  const list = await f.request('/api/v1/resumes');
  const detail = await f.request('/api/v1/resumes/' + r.artifact.resumeId);
  for (const item of [ctx, r.job, r.artifact, list.items[0], detail]) {
    assert.equal(item.sourceUrl, 'https://example.test/role?id=123');
    assert.doesNotMatch(
      JSON.stringify(item),
      /2025550142|Morgan Fictional|2025550191|jane\.doe@example\.com|PBPRIVATE/i,
    );
  }
});

test('a versioned context keeps contact data consistent with the archived PDF', async (t) => {
  const f = await fixture(t, { policy: { allowContactRead: true } });
  const key = createIntegrationToken({ dataDir: f.dataDir, scopes: INTEGRATION_SCOPES }).token;
  const r = await f.post(auto);
  const get = () => f.request(r.artifact.contextUrl, undefined, key);
  const a = await get();
  assert.deepEqual(a.contact.emails, ['jane.doe@example.com']);
  await fs.writeFile(f.master, tex.replaceAll('jane.doe@example.com', 'updated@example.test'));
  const b = await get();
  assert.equal(a.pdfSha256, b.pdfSha256);
  assert.deepEqual(b.contact.emails, a.contact.emails);
});

test('a rejected approval does not retain the full master', async (t) => {
  const f = await fixture(t);
  const pending = await f.post();
  assert.equal((await f.decide(pending.approvalId, 'reject')).http, 200);
  const record = JSON.parse(
    await fs.readFile(path.join(f.dataDir, 'integration-approvals', pending.approvalId + '.json'), 'utf8'),
  );
  assert.equal(record.status, 'rejected');
  for (const field of ['masterSource', 'latex', 'pdfBase64', 'pdfBytes', 'jobDescription', 'experience']) {
    assert.equal(Object.hasOwn(record, field), false, field);
  }
});

test('only one conflicting owner decision may succeed', async (t) => {
  const f = await fixture(t);
  const pending = await f.post();
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.after(() => release.resolve());
  const commit = f.service.commitApprovedInitialDraft.bind(f.service);
  f.service.commitApprovedInitialDraft = async (...args) => {
    entered.resolve();
    await release.promise;
    return commit(...args);
  };
  const approve = f.decide(pending.approvalId, 'approve');
  await waitForEntry(entered);
  const reject = f.decide(pending.approvalId, 'reject');
  await Promise.race([reject, pause(100)]);
  release.resolve();
  const [approved, rejected] = await Promise.all([approve, reject]);
  assert.equal(approved.http, 200);
  assert.equal(rejected.http, 409);
  assert.equal(rejected.code, 'APPROVAL_NOT_PENDING');
  assert.equal((await f.poll(pending.runId)).state, 'ready');
});

test('retry after a cache write failure and restart cannot duplicate the committed draft', async (t) => {
  const f = await fixture(t);
  const pending = await f.post({ reuseExisting: false });
  const cache = path.join(f.dataDir, 'integration-cache');
  await fs.writeFile(cache, 'synthetic fixture to simulate cache write failure');
  const first = await f.decide(pending.approvalId, 'approve');
  assert.equal(first.http, 200);
  await fs.rename(cache, cache + '.old');
  await f.stop();
  await f.start();
  assert.equal((await f.poll(pending.runId)).state, 'ready');
  const retry = await f.decide(pending.approvalId, 'approve');
  assert.equal(retry.http, 200);
  assert.deepEqual(retry.artifact, first.artifact);
  assert.equal((await f.request('/api/v1/resumes')).items.length, 1);
});

test('an interrupted approval after publication recovers the committed revision before retry', async (t) => {
  const f = await fixture(t);
  const pending = await f.post();
  const publish = f.service.commitApprovedInitialDraft.bind(f.service);
  f.service.commitApprovedInitialDraft = async (...args) => {
    await publish(...args);
    throw Object.assign(new Error('Simulate interruption before saving the receipt'), {
      statusCode: 500,
      code: 'INTERRUPTED_WRITE',
    });
  };
  const interrupted = await f.decide(pending.approvalId, 'approve');
  assert.equal(interrupted.http, 500);
  assert.equal(interrupted.code, 'INTERRUPTED_WRITE');
  await f.stop();
  await f.start();
  const retry = await f.decide(pending.approvalId, 'approve');
  assert.equal(retry.http, 200);
  const recovered = await f.poll(pending.runId);
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.artifact.pdfSha256, retry.artifact.pdfSha256);
  assert.equal((await f.request('/api/v1/resumes')).items.length, 1);
});

test('an unavailable cache cannot turn an auto publication into a failed run', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.dataDir, 'integration-cache'), 'Simulate unavailable cache');
  const opts = { ...auto, idempotencyKey: 'cache-unavailable' };
  const first = await f.post(opts);
  assert.equal(first.state, 'ready');
  assert.equal((await f.post(opts)).runId, first.runId);
  assert.equal(f.calls(), 1);
  assert.equal((await f.request('/api/v1/resumes')).items.length, 1);
});

test('staged approvals never silently follow the active archive into a different workspace', async (t) => {
  const f = await fixture(t);
  const pending = await f.post();
  const other = path.join(f.root, 'other');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'resume.tex'), tex);
  const changed = await f.request('/api/setup/archive', { resumeRepoDir: other }, f.owner());
  assert.equal(changed.http, 200);
  const result = await f.decide(pending.approvalId, 'approve');
  assert.equal(result.http, 409);
  assert.equal(result.code, 'RESUME_VERSION_CONFLICT');
  assert.equal((await f.poll(pending.runId)).state, 'needs_review');
  assert.deepEqual((await f.request('/api/v1/resumes')).items, []);
});

test('v1 health truthfully reports an installed TeX toolchain', async (t) => {
  const f = await fixture(t);
  const health = await f.service.getHealth({ inferencePolicy: 'cli-only' });
  assert.equal((await f.request('/api/v1/health')).latexAvailable, health.latex.installed);
  for (const installed of [true, false]) {
    f.service.getHealth = async () => ({ ...health, latex: { installed } });
    assert.equal((await f.request('/api/v1/health')).latexAvailable, installed);
  }
});

test('a malformed setup file cannot be silently replaced by integration init', async (t) => {
  const f = await fixture(t);
  const incomplete = '{"resumeMasterFilename":"resume.tex","resumeLibraryRoots":[';
  for (const content of [incomplete, '[]', 'null']) {
    await fs.writeFile(f.base.setupConfigPath, content);
    await assert.rejects(f.cli('init'), /Existing settings were preserved/);
    assert.equal(await fs.readFile(f.base.setupConfigPath, 'utf8'), content);
  }
});

test('a template request can be staged and reviewed', async (t) => {
  const f = await fixture(t, { useNative: native });
  const r = await f.post({ template: 'harvard' });
  assert.equal(r.state, 'needs_review', JSON.stringify(r.error));
  assert.equal((await f.decide(r.approvalId, 'approve')).http, 200);
  assert.equal((await f.poll(r.runId)).state, 'ready');
});

test('a cancelled queued run never calls the adapter', async (t) => {
  const f = await fixture(t, { holdFirst: true });
  const first = await f.post({ ...auto, wait: false });
  await waitForEntry(f.entered);
  const next = await f.post({ ...auto, wait: false, sourceUrl: 'https://example.test/cancel' });
  assert.equal(next.state, 'queued');
  const cancelled = await f.request(next.statusUrl + '/cancel', {});
  f.release.resolve();
  await f.done(first.runId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(f.calls(), 1);
});

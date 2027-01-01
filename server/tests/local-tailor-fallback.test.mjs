import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { TailorService } from '../tailor-service.mjs';

const jobDescription = 'Northline is hiring a Backend Engineer to build maintainable Python services. ' +
  'You will develop FastAPI endpoints for a service ticket product, design PostgreSQL queries, and use pytest ' +
  'to verify API behavior and handle invalid status transitions. Work with engineers on validation, missing records, ' +
  'and test coverage. Include experience with SQL and collaborative software delivery. React and TypeScript experience is welcome.';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-local-tailor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tex = await fs.readFile(new URL('../../resume-sample/resume.tex', import.meta.url), 'utf8');
  const pdf = await fs.readFile(new URL('../../resume-sample/resume.pdf', import.meta.url));
  await fs.writeFile(path.join(root, 'resume.tex'), tex);
  const renderer = {
    status: async () => ({ ready: true }),
    compile: async () => ({ ok: true, pdf, logSummary: { overfullHbox: [], overfullVbox: [] } }),
  };
  const identity = { companyName: 'Northline', jobTitle: 'Backend Engineer' };
  let respond;
  let calls = 0;
  const endpoint = http.createServer(async (req, res) => {
    calls++;
    let body = '';
    for await (const part of req.setEncoding('utf8')) body += part;
    const prompt = JSON.parse(body).messages.at(-1).content;
    const context = JSON.parse(prompt.split('Editable targets and candidate sources:\n')[1]);
    const data = { ...identity, jobIdentityEvidence: identity, baseRevision: context.revision, operations: [],
      matchedKeywords: [], missingKeywords: [], ...respond(context) };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(data) } }] }));
  });
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => endpoint.close(resolve)));
  const baseUrl = `http://127.0.0.1:${endpoint.address().port}/v1`;
  const registry = new AgentRegistry().register(new DirectApiAdapter({ env: {
    API_PROVIDER: 'local', LOCAL_API_BASE_URL: baseUrl, API_MODEL: 'fixture',
  } }));
  const service = new TailorService({ config: { resumeRepoDir: root, extraPathDirs: [], maxRepairAttempts: 0 }, registry, renderer });
  async function generate(response = () => ({}), input = {}, options = {}) {
    respond = response;
    return service.runTailorJob({ ...identity, jobDescription, agentId: 'api', ...input },
      { durable: true, stageInitial: (draft) => draft, ...options });
  }
  return { tex, generate, baseUrl, calls: () => calls };
}

test('local generation promotes existing backend evidence after seven unchanged rewrites, preserving raw TeX', async (t) => {
  const { tex, generate, calls } = await fixture(t);
  const echo = ({ targets }) => {
    const bullets = targets.filter(({ operation }) => operation === 'rewrite_bullet').slice(0, 7);
    assert.equal(bullets.length, 7);
    return { operations: bullets.map(({ operation, id, text, formattedText }) =>
      ({ operation, targetId: id, text: formattedText || text, facts: [] })) };
  };
  const lines = tex.split('\n');
  const first = lines.findIndex((line) => line.includes('Built a \\textbf{React}'));
  assert.ok(first > 0 && lines[first + 1].includes('FastAPI'));
  [lines[first], lines[first + 1]] = [lines[first + 1], lines[first]];
  const expected = lines.join('\n') + '\n';
  for (const draft of [
    await generate(echo, { apiProvider: 'local' }),
    // The integration API does not forward provider settings from the caller.
    await generate(echo, {}, { untrustedCaller: true }),
    await generate(),
  ]) {
    assert.equal(draft.latex, expected);
    assert.equal(draft.changeSummary.length, 1);
    assert.match(draft.changeSummary[0], /^Reordered bullets in Projects .*Service Ticket Board/);
  }
  assert.equal(calls(), 3);
});

test('local fallback abstains on weak or tied evidence, invalid proposals, explicit instructions and hosted providers', async (t) => {
  const { tex, generate, baseUrl } = await fixture(t);
  for (const posting of [
    'Northline needs FastAPI for the Backend Engineer role.',
    'Northline requires React, TypeScript, FastAPI and PostgreSQL.',
    'Northline needs React and TypeScript. FastAPI and PostgreSQL are optional.',
    'Northline is hiring a Backend Engineer.\nPreferred qualifications:\n- FastAPI\n- PostgreSQL',
    'Northline is hiring a Backend Engineer for a new product.',
  ]) {
    const draft = await generate(undefined, { jobDescription: posting });
    assert.equal(draft.latex, tex + '\n');
    assert.deepEqual(draft.changeSummary, ['The editable text is unchanged.']);
  }
  for (const draft of [
    await generate(() => ({ baseRevision: 'stale' })),
    await generate(() => ({ operations: null })),
    await generate(() => ({ operations: [{ operation: 'rewrite_bullet', targetId: 'invalid', text: 'Missing target.' }] })),
    await generate(({ targets }) => {
      const target = targets.find(({ operation }) => operation === 'rewrite_bullet');
      return { operations: Array(2).fill({ operation: target.operation, targetId: target.id,
        text: target.formattedText || target.text, facts: [] }) };
    }),
    await generate(({ targets }) => ({ operations: [{ operation: 'rewrite_bullet',
      targetId: targets.find(({ operation }) => operation === 'rewrite_bullet').id, text: 'Managed 400 Kubernetes systems.', facts: [] }] })),
    await generate(undefined, { userPrompt: 'Keep my original order.' }),
    await generate(undefined, { systemPrompt: 'Preserve the order of every bullet.' }),
    await generate(undefined, { apiProvider: 'openai', apiBaseUrl: baseUrl }),
  ]) {
    assert.equal(draft.latex, tex + '\n');
    assert.deepEqual(draft.changeSummary, []);
  }
});

test('a valid model order takes precedence over local relevance scoring', async (t) => {
  const { generate } = await fixture(t);
  const draft = await generate(({ targets }) => {
    const list = targets.find(({ bulletIds }) => bulletIds?.length === 3);
    return { operations: [{ operation: 'reorder_bullets', targetId: list.id, text: [...list.bulletIds].reverse().join(',') }] };
  });
  assert.match(draft.latex, /Wrote \\textbf\{pytest\}.*\n.*Implemented \\textbf\{FastAPI\}/);
  assert.equal(draft.changeSummary.length, 1);
});

test('a local model can reorder complete bullet lists using their exact role IDs', async (t) => {
  const { generate } = await fixture(t);
  const draft = await generate(({ targets }) => ({
    operations: targets.filter(({ bulletIds }) => bulletIds?.length >= 2).slice(0, 3).map((list) => ({
      operation: 'reorder_bullets', targetId: list.roleId,
      text: [...list.bulletIds.slice(1), list.bulletIds[0]].join(', '),
    })),
  }), {}, { untrustedCaller: true });
  assert.equal(draft.changeSummary.length, 3);
  assert.match(draft.latex, /Implemented \\textbf\{FastAPI\}.*\n.*Wrote \\textbf\{pytest\}.*\n.*Built a \\textbf\{React\}/);
});

test('role IDs cannot reorder incomplete, duplicate, stale or cross-role bullet lists', async (t) => {
  const { tex, generate } = await fixture(t);
  for (const kind of ['missing', 'duplicate', 'stale', 'cross-role', 'wrong-role', 'unknown']) {
    const draft = await generate(({ targets, revision }) => {
      const list = targets.find(({ bulletIds }) => bulletIds?.length === 3);
      const other = targets.find(({ bulletIds }) => bulletIds?.length === 2);
      const order = [...list.bulletIds].reverse();
      if (kind === 'missing') order.pop();
      if (kind === 'duplicate') order[0] = order[1];
      if (kind === 'cross-role') order[0] = other.bulletIds[0];
      const targetId = kind === 'wrong-role' ? other.roleId : kind === 'unknown' ? 'role-unknown' : list.roleId;
      return { baseRevision: kind === 'stale' ? 'previous' : revision,
        operations: [{ operation: 'reorder_bullets', targetId, text: order.join(', ') }] };
    });
    assert.equal(draft.latex, tex + '\n', kind);
    assert.deepEqual(draft.changeSummary, [], kind);
  }
});

test('a correctly targeted but unchanged order still permits the local relevance fallback', async (t) => {
  const { generate } = await fixture(t);
  const draft = await generate(({ targets }) => {
    const list = targets.find(({ bulletIds }) => bulletIds?.length === 3);
    return { operations: [{ operation: 'reorder_bullets', targetId: list.id, text: list.bulletIds.join(', ') }] };
  });
  assert.match(draft.latex, /Implemented \\textbf\{FastAPI\}.*\n.*Built a \\textbf\{React\}/);
  assert.equal(draft.changeSummary.length, 1);
});

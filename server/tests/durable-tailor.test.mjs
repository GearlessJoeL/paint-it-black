import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer } from '../index.mjs';
import { RESUME_EDITOR_ORIGIN } from '../resume-editor.mjs';
import { recoverArchivePublication } from '../archive-publication.mjs';
import { describeStructuredEditDocument } from '../structured-edit-document.mjs';
import { createTailorRuns } from '../tailor-runs.mjs';

const SAMPLE_TEX = new URL('../../resume-sample/resume.tex', import.meta.url);
const SAMPLE_PDF = new URL('../../resume-sample/resume.pdf', import.meta.url);

function events(text) {
  return text.trim().split('\n\n').filter((frame) => frame.startsWith('event: ')).map((frame) => {
    const [event, payload] = frame.split('\n');
    return [event.slice(7), JSON.parse(payload.slice(6))];
  });
}

test('durable generation, reconnection, staging, restart and idempotent apply', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-durable-tailor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { dataDir: path.join(root, 'data'), resumeRepoDir: root, revisionsDir: path.join(root, 'revisions') };
  const pdf = await fs.readFile(SAMPLE_PDF);
  await fs.copyFile(SAMPLE_TEX, path.join(root, 'resume.tex'));
  const registry = new AgentRegistry();
  const rewritten = 'Built a **TypeScript** and **React** interface to filter by status, submit service tickets, ' +
    'and show validation errors next to relevant form fields.';
  let providerCalls = 0;
  registry.register({ id: 'api', label: 'Fixture', async runUnifiedTurn({ prompt, schema }) {
    providerCalls += 1;
    const { revision, targets } = JSON.parse(prompt.split('Editable targets and candidate sources:\n')[1]);
    if (prompt.includes('Unverified company: 742198')) {
      assert.match(prompt, /Verify the proposed resume title/);
      assert.match(prompt, /Unverified job title: Assistant/);
      assert.match(prompt, /Unverified browser page title: Beacon Entry Level Software Engineer - 742198 - Northstar/);
      assert.match(prompt, /Maintain the event streaming platform/);
      assert.ok(schema.required.includes('jobIdentityEvidence'));
      assert.deepEqual(schema.properties.jobIdentityEvidence.required, ['companyName', 'jobTitle']);
      return { data: {
        companyName: 'Northstar', jobTitle: 'Beacon Entry Level Software Engineer',
        jobIdentityEvidence: { companyName: 'Northstar', jobTitle: 'Beacon Entry Level Software Engineer' },
        baseRevision: revision, operations: [],
      } };
    }
    const list = targets.find(({ bulletIds }) => bulletIds?.length > 2);
    const other = targets.find((target) => target.operation === 'rewrite_bullet' && !list.bulletIds.includes(target.id));
    const lowRelevance = targets.find(({ text }) => text.startsWith('Uses station checklists'));
    const protectedBullet = targets.find(({ text }) => text.startsWith('Wrote SQL queries'));
    return { data: { companyName: 'Paper Hill', jobTitle: 'Librarian', baseRevision: revision, operations: [
      { operation: 'reorder_bullets', targetId: list.id, text: [...list.bulletIds].reverse().join(',') },
      { operation: 'rewrite_bullet', targetId: list.bulletIds[0], text: rewritten, facts: [] },
      { operation: 'rewrite_bullet', targetId: other.id, text: 'Managed Kubernetes across 400 systems.', facts: [] },
      { operation: 'delete_bullet', targetId: lowRelevance.id, text: '' },
      { operation: 'delete_bullet', targetId: protectedBullet.id, text: '' },
    ] } };
  } });
  const authenticator = { requestOrigin: (req) => `http://${req.headers.host}`, originAllowed: () => true, verify: () => true };
  const compiler = { status: async () => ({ ready: true }), compile: async () => ({ ok: true, pdf,
    logSummary: { pageCount: 9, hasSevereOverfull: false, overfullHbox: [], overfullVbox: [] } }) };
  let server;
  let base;
  async function start() {
    ({ server } = createCompanionServer({ config, registry, authenticator, manualTexCompiler: compiler }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  async function close() {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
  }
  t.after(close);
  const post = (route, body) => fetch(base + route, { method: 'POST', headers: {
    'content-type': 'application/json', origin: RESUME_EDITOR_ORIGIN,
  }, body: JSON.stringify(body) });
  const finish = async (route, body) => events(await (await post(route, body)).text());
  const posting = { jobDescription: 'Paper Hill is looking for a keeper of antique maps. Required skills: SQL, PostgreSQL.',
    sourceUrl: 'https://example.test/role/1', agentId: 'api', apiProvider: 'endpoint', apiBaseUrl: 'http://127.0.0.1:1234', runId: 'fixture-initial' };

  await start();
  const first = await finish('/api/tailor', posting);
  const original = first.find(([name]) => name === 'done')?.[1];
  assert.ok(original, JSON.stringify(first));
  assert.equal(original.activeVersion, 1);
  assert.equal(original.pageCount, 1);
  assert.equal(original.pageTarget, 1);
  assert.equal(providerCalls, 1);
  const savedTex = await fs.readFile(original.texPath, 'utf8');
  const projectBullets = (tex) => describeStructuredEditDocument(tex).targets.filter(({ role, operation }) =>
    role?.organization === 'Service Ticket Board' && operation === 'rewrite_bullet').map(({ text }) => text);
  assert.deepEqual(original.editOutcomes.map(({ operation, status }) => [operation, status]), [
    ['reorder_bullets', 'applied'], ['rewrite_bullet', 'applied'], ['delete_bullet', 'applied'],
  ]);
  const expected = projectBullets(await fs.readFile(SAMPLE_TEX, 'utf8'));
  expected[0] = rewritten.replaceAll('**', '');
  assert.deepEqual(projectBullets(savedTex), expected.reverse());
  assert.doesNotMatch(savedTex, /Managed Kubernetes across 400 systems/);
  assert.doesNotMatch(savedTex, /Uses station checklists/);
  assert.match(savedTex, /Wrote \\textbf\{SQL\} queries/);
  assert.ok(original.changeSummary.some((change) => change.startsWith('Removed a bullet from')));
  assert.equal((await finish('/api/tailor', posting)).find(([name]) => name === 'done')?.[1].activeVersion, 1);
  assert.equal(providerCalls, 1);

  const regenerate = { ...posting, runId: 'fixture-regenerate', mode: 'fresh', resumeId: original.resumeId,
    baseVersion: 1, feedback: 'Tailor for the map collection.' };
  const second = await finish('/api/regenerate', regenerate);
  const staged = second.find(([name]) => name === 'candidate')?.[1]?.candidate;
  assert.ok(staged, JSON.stringify(second));
  assert.equal(second.some(([name]) => name === 'done'), false);
  assert.equal(staged.baseVersion, 1);
  assert.equal(staged.pageCount, 1);
  const route = `/api/resumes/${original.resumeId}/candidate`;
  const preview = await fetch(base + staged.pdfUrl);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), pdf);

  const deletion = await post(`/api/resumes/${original.resumeId}/delete`, {});
  assert.equal(deletion.status, 409);
  assert.equal((await deletion.json()).code, 'RESUME_REVIEW_EXISTS');

  // Generating from the same posting without an open draft must identify the pending review.
  const blockedId = 'fixture-blocked-retry';
  const blocked = await finish('/api/tailor', { ...posting, runId: blockedId });
  const pendingCandidate = { id: staged.id, resumeId: original.resumeId };
  assert.deepEqual(blocked.find(([name]) => name === 'error')?.[1], {
    code: 'RESUME_REVIEW_EXISTS', message: 'Review or discard the current candidate before regenerating.', pendingCandidate,
  });
  const failed = blocked.at(-1)[1];
  assert.equal(failed.state, 'failed');
  assert.equal(failed.code, 'RESUME_REVIEW_EXISTS');
  assert.deepEqual(failed.pendingCandidate, pendingCandidate);
  assert.equal(failed.candidate, undefined);
  assert.equal(providerCalls, 2);

  await close();
  await start();
  const reconnected = events(await (await fetch(base + `/api/runs/${blockedId}/events`)).text());
  assert.deepEqual(reconnected, [['run', failed]]);
  assert.equal(providerCalls, 2);
  const found = await (await post(route, { action: 'read' })).json();
  assert.equal(found.candidate.id, staged.id);
  assert.equal(found.candidate.conflict, false);
  const applied = await (await post(route, { action: 'apply', candidateId: staged.id })).json();
  assert.equal(applied.draft?.activeVersion, 2, JSON.stringify(applied));
  assert.equal(applied.candidate, null);
  assert.equal(applied.revision.version, 2);
  assert.deepEqual(Buffer.from(await (await fetch(base + applied.revision.pdfUrl)).arrayBuffer()), pdf);
  const replay = await (await post(route, { action: 'apply', candidateId: staged.id })).json();
  assert.equal(replay.revision.version, 2);
  assert.equal(providerCalls, 2);

  const sameTitle = await finish('/api/tailor', { ...posting, runId: 'fixture-second-job', sourceUrl: 'https://example.test/role/2' });
  const separate = sameTitle.find(([name]) => name === 'done')?.[1];
  assert.equal(separate?.activeVersion, 1, JSON.stringify(sameTitle));
  assert.notEqual(separate.resumeId, original.resumeId);
  const fromJob = await finish('/api/tailor', { ...posting, runId: 'fixture-same-job' });
  assert.equal(fromJob.find(([name]) => name === 'candidate')?.[1].candidate.resumeId, original.resumeId, JSON.stringify(fromJob));

  // A different job at the same URL must not inherit the previous draft's name or pending review.
  const previousCalls = providerCalls;
  const corrected = await finish('/api/tailor', {
    ...posting, runId: 'fixture-updated-posting', companyName: '742198', jobTitle: 'Assistant',
    pageTitle: 'Beacon Entry Level Software Engineer - 742198 - Northstar',
    jobDescription: 'Maintain the event streaming platform and implement code reviews.',
  });
  const draft = corrected.find(([name]) => name === 'done')?.[1];
  assert.ok(draft, JSON.stringify(corrected));
  assert.equal(providerCalls, previousCalls + 1);
  assert.notEqual(draft.resumeId, original.resumeId);
  assert.equal(draft.companyName, 'Northstar');
  assert.equal(draft.jobTitle, 'Beacon Entry Level Software Engineer');
  assert.equal(draft.folderSlug, 'northstar-beacon-entry-level-software-engineer');
  assert.equal(draft.pdfFilename, 'resume-' + draft.folderSlug + '.pdf');
  assert.equal((await fs.readFile(draft.jobMdPath, 'utf8')).split('\n')[0], '# Northstar — Beacon Entry Level Software Engineer');
  const saved = JSON.parse(await fs.readFile(path.join(draft.wslDir, 'metadata.json'), 'utf8'));
  assert.deepEqual([saved.companyName, saved.jobTitle, saved.pdfFilename], [draft.companyName, draft.jobTitle, draft.pdfFilename]);
  assert.equal(Object.hasOwn(saved, 'jobIdentityEvidence'), false);

  const missing = await finish('/api/tailor', { ...posting, runId: 'fixture-unverified',
    jobDescription: 'The team will work on community events and logistics.' });
  assert.equal(missing.find(([name]) => name === 'error')?.[1].code, 'JOB_IDENTITY_UNCLEAR', JSON.stringify(missing));
  assert.ok(!missing.some(([name]) => name === 'done'));

  // A new master can target the exact same posting without replacing the prior V1 or its preview.
  const target = { ...posting, sourceUrl: separate.sourceUrl };
  const previous = await finish('/api/tailor', { ...target, runId: 'fixture-before-import' });
  const pending = previous.find(([name]) => name === 'candidate')[1].candidate;
  const pendingFile = path.join(config.dataDir, 'review-candidates', separate.resumeId + '.json');
  const savedPreview = await fs.readFile(pendingFile);
  const savedSource = await fs.readFile(separate.texPath);
  const reviewId = crypto.randomUUID();
  const reviewed = path.join(config.dataDir, 'resume', '.review-' + reviewId);
  await fs.mkdir(reviewed, { recursive: true });
  const revised = (await fs.readFile(SAMPLE_TEX, 'utf8')).replace('Service Ticket Board', 'Updated Ticket Board');
  await fs.writeFile(path.join(reviewed, 'resume.tex'), revised);
  await fs.writeFile(path.join(reviewed, 'resume-import.json'), JSON.stringify({ filename: 'resume.tex', pages: 1 }));
  assert.equal((await post('/api/setup/resume/activate', { reviewId })).status, 200);
  const { items } = await (await fetch(base + '/api/resumes')).json();
  const active = items.find((item) => item.active);
  assert.equal(items.find((item) => item.previous).id, separate.masterId);
  const fresh = await finish('/api/tailor', { ...target, runId: 'fixture-after-import', resumeId: active.id });
  const updated = fresh.find(([name]) => name === 'done')?.[1];
  assert.equal(updated?.masterId, active.id, JSON.stringify(fresh));
  assert.equal(updated.activeVersion, 1);
  assert.notEqual(updated.resumeId, separate.resumeId);
  assert.match(await fs.readFile(updated.texPath, 'utf8'), /Updated Ticket Board/);
  const { draft: prior } = await (await post(`/api/resumes/${separate.resumeId}`, {})).json();
  assert.equal(prior.activeVersion, 1);
  assert.equal(prior.candidate.id, pending.id);
  assert.equal(prior.candidate.conflict, false);
  assert.deepEqual(await fs.readFile(pendingFile), savedPreview);
  assert.deepEqual(await fs.readFile(separate.texPath), savedSource);
});

test('a detached run is independently cancellable and cancellation survives restart', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-cancel-run-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runs = createTailorRuns(root);
  const runId = 'detached-fixture-run';
  let calls = 0;
  const operation = ({ signal }) => {
    calls += 1;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const job = await runs.start(runId, '/api/tailor', {}, operation);
  assert.equal((await runs.start(runId, '/api/tailor', {}, operation)).status.state, 'running');
  assert.equal(calls, 1);
  assert.equal((await runs.cancel(runId)).state, 'cancelling');
  await job.completion;
  assert.equal((await createTailorRuns(root).read(runId)).status.state, 'cancelled');
});

test('publication recovery rolls back before metadata and keeps bytes after metadata', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-publication-crash-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const tex = path.join(directory, 'resume.tex');
  const pdf = path.join(directory, 'resume.pdf');
  const metadata = path.join(directory, 'metadata.json');
  const original = ['saved source', 'saved pdf', '{"activeVersion":1}'];
  const next = ['candidate source', 'candidate pdf', '{"activeVersion":2}'];
  const files = [tex, pdf, metadata];
  await Promise.all(files.map((filename, index) => fs.writeFile(filename, original[index])));
  const script = `
  import fs from 'node:fs/promises';
  import { publishArchiveFiles } from ${JSON.stringify(new URL('../archive-publication.mjs', import.meta.url).href)};
  const [destination, files, text] = process.argv.slice(1);
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (destination === to) process.exit(73);
  };
  await publishArchiveFiles(new Map(JSON.parse(files).map((file, index) => [file, { text: JSON.parse(text)[index] }])), async () => {});
  `;
  for (const [destination, expected] of [[tex, original], [metadata, next]]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, destination, JSON.stringify(files), JSON.stringify(next)]);
    assert.equal(child.status, 73, child.stderr?.toString());
    await recoverArchivePublication(directory);
    assert.deepEqual(await Promise.all(files.map((filename) => fs.readFile(filename, 'utf8'))), expected);
    assert.deepEqual((await fs.readdir(directory)).sort(), ['metadata.json', 'resume.pdf', 'resume.tex']);
  }
});

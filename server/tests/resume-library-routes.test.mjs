import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { loadConfig } from '../config.mjs';
import { createCompanionServer } from '../index.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';

function master(name, bullet) {
  return String.raw`\documentclass{article}
\newcommand{\resumeItem}[1]{\noindent #1\par}
\begin{document}
\textbf{${name}}\par
\section{Work Experience}
\resumeItem{${bullet}}
\end{document}
`;
}

test('sidebar routes load, edit, export and delete same-job drafts independently across workspaces', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-resumes-api-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'data');
  const resumeRepoDir = path.join(temp, 'configured-resume');
  const priorImport = path.join(dataDir, 'resume', 'resume-100-fictitious');
  const cases = [
    [resumeRepoDir, 'Avery Example', 'Organized pantry inventory records.'],
    [priorImport, 'Jordan Sample', 'Prepared front desk handoff notes.'],
  ];
  for (const [dir, name, bullet] of cases) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'resume.tex'), master(name, bullet));
  }
  const prompts = [];
  let ongoing;
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture CLI',
    async runStructuredPrompt({ prompt }) {
      prompts.push(prompt);
      if (ongoing) {
        ongoing.entered();
        await ongoing.wait;
      }
      const isChat = prompt.includes('Clarify the front desk bullet.');
      const isPantry = prompt.includes('pantry inventory');
      const latex = isChat ? 'Wrote clear handoff notes for the front desk.' : isPantry
        ? 'Kept inventory records organized for the pantry.' : 'Wrote front desk handoff notes.';
      return { data: { intent: isChat ? 'edit' : 'generate', slots: [{ id: 'B1', latex }] } };
    },
  });
  const overrides = { dataDir, resumeRepoDir };
  const { server, config } = createCompanionServer({ config: overrides, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  function request(url, body) {
    return fetch(base + url, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'chrome-extension://fixture' },
      body: JSON.stringify(body),
    });
  }
  async function json(url, body) {
    const response = await request(url, body);
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data;
  }
  async function job(endpoint, body) {
    const response = await request(endpoint, body);
    assert.equal(response.status, 200);
    const events = [...(await response.text()).matchAll(/^event: ([^\n]+)\ndata: ([^\n]+)$/gm)]
      .map(([, name, payload]) => [name, JSON.parse(payload)]);
    const done = events.find(([name]) => name === 'done')?.[1];
    assert.ok(done, events.find(([name]) => name === 'error')?.[1]?.message);
    return done;
  }
  async function pdf(url) {
    const response = await request(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/pdf');
    return Buffer.from(await response.arrayBuffer());
  }
  const route = (id, action) => `/api/resumes/${id}/${action}`;

  const initial = await json('/api/resumes');
  assert.equal(initial.items.length, 2);
  assert.ok(initial.items.every(({ kind, hasTex }) => kind === 'master' && hasTex));
  const active = initial.items.find(({ active }) => active);
  const historical = initial.items.find(({ active }) => !active);
  assert.ok(active && historical);
  assert.ok(!JSON.stringify(initial).includes(temp));
  const masterContext = await json(route(historical.id, 'load'), {});
  assert.equal(masterContext.resumeId, historical.id);
  assert.equal(config.resumeRepoDir, resumeRepoDir);

  const input = { agentId: 'fixture', companyName: 'Fictional Center', companyManual: true,
    jobTitle: 'Operations Assistant', jobTitleManual: true,
    jobDescription: 'Maintain daily records, coordinate supplies, and prepare handoff notes for the next shift.' };
  const first = await job('/api/tailor', input);
  const second = await job('/api/tailor', { ...input, resumeId: historical.id });
  assert.equal(first.folderSlug, second.folderSlug);
  assert.notEqual(first.resumeId, second.resumeId);
  assert.equal(first.activeVersion, 1);
  assert.equal(second.activeVersion, 1);
  assert.equal(first.pageCount, 1);
  assert.equal(second.pageCount, 1);
  const firstBytes = await pdf(first.downloadUrl);
  const secondBytes = await pdf(second.revisions[0].pdfUrl);
  assert.match(await extractResumePdfText(firstBytes), /Avery Example/);
  assert.match(await extractResumePdfText(secondBytes), /Jordan Sample/);

  const loaded = await json(route(second.resumeId, 'load'), {});
  assert.equal(loaded.draft.folderSlug, second.folderSlug);
  assert.equal(loaded.draft.jobDescription, input.jobDescription);
  assert.equal(loaded.draft.resumeId, second.resumeId);

  const entered = Promise.withResolvers();
  const continueJob = Promise.withResolvers();
  ongoing = { entered: entered.resolve, wait: continueJob.promise };
  const editing = job('/api/chat', { ...input, resumeId: second.resumeId,
    folderSlug: 'forged-folder-slug', message: 'Clarify the front desk bullet.' });
  await Promise.race([entered.promise, editing.then(() => assert.fail('Expected the fixture to wait in the active edit.'))]);
  try {
    const busyDelete = await request(route(second.resumeId, 'delete'), {});
    assert.equal(busyDelete.status, 409);
  } finally {
    continueJob.resolve();
    ongoing = null;
  }
  const edited = await editing;
  assert.equal(edited.resumeId, second.resumeId);
  assert.equal(edited.activeVersion, 2);
  assert.match(prompts.at(-1), /front desk handoff/);
  assert.deepEqual(await pdf(edited.revisions[0].pdfUrl), secondBytes);
  const editedTex = await request(route(edited.resumeId, 'tex?version=2'));
  assert.equal(editedTex.status, 200);
  assert.match(await editedTex.text(), /Wrote clear handoff notes/);

  assert.equal((await request(route(second.resumeId, 'trash'), {})).status, 404);
  const deleted = await json(route(second.resumeId, 'delete'), {});
  assert.deepEqual(Object.keys(deleted), ['items']);
  assert.ok(!deleted.items.some(({ id }) => id === second.resumeId));
  assert.equal((await request(edited.revisions[0].pdfUrl)).status, 404);
  assert.equal((await request(edited.revisions[1].pdfUrl)).status, 404);
  assert.deepEqual(await pdf(first.revisions[0].pdfUrl), firstBytes);
  assert.equal((await request(route(second.resumeId, 'restore'), {})).status, 404);

  assert.equal((await request(route(active.id, 'delete'), {})).status, 409);
  const replaced = await json(route(active.id, 'delete'), { replacementId: historical.id });
  assert.ok(replaced.items.some(({ id, active: selected }) => id === historical.id && selected));
  assert.equal(config.resumeRepoDir, await fs.realpath(priorImport));
  assert.equal(loadConfig(overrides).resumeRepoDir, await fs.realpath(priorImport));
  assert.deepEqual(await pdf(first.revisions[0].pdfUrl), firstBytes);
  assert.ok((await json('/api/resumes')).items.some(({ id }) => id === first.resumeId));
  assert.equal((await fetch(base + '/api/resumes', { headers: { Origin: 'http://localhost:8000' } })).status, 403);

  const looseDir = path.join(priorImport, 'Applications');
  await fs.mkdir(looseDir);
  const looseFilename = 'Desk Sample.tex';
  const loose = master('Marion Fiction', 'Scheduled evening service shifts.');
  await fs.writeFile(path.join(looseDir, looseFilename), loose);
  const looseItem = (await json('/api/resumes')).items.find(({ filename }) => filename === looseFilename);
  assert.equal(looseItem.kind, 'loose');
  assert.equal(looseItem.hasPdf, false);
  const newMaster = await json(route(looseItem.id, 'load'), {});
  const catalogued = (await json('/api/resumes')).items.find(({ id }) => id === newMaster.resumeId);
  assert.equal(catalogued.name, looseFilename);
  assert.equal(catalogued.active, false);
  assert.match(await extractResumePdfText(await pdf(route(newMaster.resumeId, 'pdf'))), /Marion Fiction/);
  assert.equal(await fs.readFile(path.join(looseDir, looseFilename), 'utf8'), loose);
});

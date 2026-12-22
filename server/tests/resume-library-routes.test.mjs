import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { loadConfig } from '../config.mjs';
import { COMPANION_EXTENSION_ORIGIN, createCompanionServer, fetch } from './companion-http-fixture.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';
import { RESUME_EDITOR_ORIGIN } from '../resume-editor.mjs';
import { activateResumeMaster } from '../resume-setup.mjs';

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
  const activeWorkspace = path.join(temp, 'active-workspace');
  const priorImport = path.join(dataDir, 'resume', 'resume-100-fictitious');
  const cases = [
    [activeWorkspace, 'Avery Example', 'Organized pantry inventory records.'],
    [priorImport, 'Jordan Sample', 'Prepared front desk handoff notes.'],
  ];
  for (const [dir, name, bullet] of cases) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'resume.tex'), master(name, bullet));
  }
  await fs.symlink(activeWorkspace, resumeRepoDir, 'dir');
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
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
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
  assert.equal(first.masterId, active.id);
  assert.equal(second.masterId, historical.id);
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
  assert.equal(loaded.draft.masterId, historical.id);

  const experiences = '/api/experiences';
  const scopedExperiences = (resumeId) => experiences + '?resumeId=' + resumeId;
  const historicalFacts = await json(scopedExperiences(second.resumeId));
  const activeFacts = await json(scopedExperiences(first.resumeId));
  assert.equal(historicalFacts.master, activeFacts.master);
  assert.notEqual(historicalFacts.revision, activeFacts.revision);
  assert.equal((await json(experiences)).revision, activeFacts.revision);
  assert.match(historicalFacts.targets[0].label, /front desk/);
  assert.match(activeFacts.targets[0].label, /pantry/);
  const saveFact = { action: 'save', resumeId: second.resumeId, master: historicalFacts.master,
    revision: historicalFacts.revision, text: 'Prepared evening handoff notes.', targetKey: historicalFacts.targets[0].key };
  assert.equal((await request(experiences, { ...saveFact, master: 'another.tex' })).status, 409);
  assert.equal((await request(experiences, { ...saveFact, resumeId: first.resumeId })).status, 409);
  const historyWithFact = await json(experiences, saveFact);
  assert.equal(historyWithFact.entries[0].text, saveFact.text);
  assert.deepEqual((await json(scopedExperiences(historical.id))).entries, historyWithFact.entries);
  assert.deepEqual((await json(experiences)).entries, []);

  const reused = await job('/api/tailor', { ...input, companyName: 'Fictional Archive', resumeId: historical.id });
  assert.equal(reused.experience, null);
  assert.doesNotMatch(await extractResumePdfText(await pdf(reused.downloadUrl)), /Prepared evening handoff notes/);
  assert.doesNotMatch(prompts.at(-1), /Prepared evening handoff notes/);
  assert.equal(config.resumeRepoDir, resumeRepoDir);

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

  const activePdf = await pdf(edited.downloadUrl);
  const metadataPath = path.join(edited.wslDir, 'metadata.json');
  const activeMetadata = await fs.readFile(metadataPath, 'utf8');
  const activeSource = await fs.readFile(edited.texPath, 'utf8');
  const previous = await json(route(second.resumeId, 'load'), { version: 1 });
  assert.equal(previous.kind, 'draft');
  assert.equal(previous.viewingVersion, 1);
  assert.equal(previous.draft.readOnly, false);
  assert.equal(previous.draft.activeVersion, 2);
  assert.equal(previous.draft.downloadUrl, edited.revisions[0].pdfUrl);
  assert.equal(previous.draft.activePdfUrl, edited.downloadUrl);
  assert.equal(previous.draft.activeHasPdf, true);
  assert.equal(previous.draft.activeHasTex, true);
  assert.deepEqual(await pdf(previous.draft.downloadUrl), secondBytes);
  assert.match(await (await request(previous.draft.texUrl)).text(), /Wrote front desk handoff notes/);
  assert.deepEqual(await pdf(previous.draft.activePdfUrl), activePdf);
  assert.equal(await fs.readFile(metadataPath, 'utf8'), activeMetadata);
  assert.equal(await fs.readFile(edited.texPath, 'utf8'), activeSource);
  assert.equal((await request(route(second.resumeId, 'load'), { version: 99 })).status, 404);
  assert.equal((await request(route(second.resumeId, 'load'), { version: '1' })).status, 400);
  assert.equal((await request(route(second.resumeId, 'load'), { version: 0 })).status, 400);

  assert.equal((await request(route(second.resumeId, 'trash'), {})).status, 404);
  const deleted = await json(route(second.resumeId, 'delete'), {});
  assert.deepEqual(Object.keys(deleted), ['items']);
  assert.ok(!deleted.items.some(({ id }) => id === second.resumeId));
  assert.equal((await request(scopedExperiences(second.resumeId))).status, 404);
  assert.equal((await request(experiences, saveFact)).status, 404);
  assert.deepEqual((await json(scopedExperiences(historical.id))).entries, historyWithFact.entries);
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

test('quick delete rechecks both master IDs and keeps drafts, user originals and nested imports safe', async (t) => {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paint-previous-master-')));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'data');
  const old = path.join(dataDir, 'resume', 'resume-12345678-abcd');
  const current = path.join(old, 'application-2026-01-20-fabc');
  const original = path.join(temp, 'original');
  const importedAt = '2026-01-20T10:00:00.000Z';
  for (const folder of [old, current, original]) {
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, folder === original ? 'cv.tex' : 'resume.tex'), 'sample source');
    if (folder === original) continue;
    await fs.writeFile(path.join(folder, 'original.tex.txt'), 'sample source');
    await fs.writeFile(path.join(folder, 'resume-import.json'), JSON.stringify({ filename: 'Sample.tex', importedAt }));
  }
  const initial = loadConfig({ dataDir });
  await activateResumeMaster(initial, original);
  await activateResumeMaster(initial, old);
  const { server, config } = createCompanionServer({ config: { dataDir } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/resumes`;
  const list = async () => (await (await fetch(base)).json()).items;
  const remove = (id, previousMasterOf) => fetch(`${base}/${id}/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
    body: JSON.stringify({ previousMasterOf }),
  });
  const before = await list();
  const userSource = before.find((item) => item.previous);
  const previous = before.find((item) => item.active);
  assert.equal(userSource.kind, 'master');
  assert.equal(userSource.filename, 'cv.tex');
  assert.equal(userSource.canQuickDelete, false);
  assert.equal((await remove(userSource.id, previous.id)).status, 409);
  const firstDraft = path.join(original, 'tailored', 'original-job');
  await fs.mkdir(firstDraft, { recursive: true });
  await fs.writeFile(path.join(firstDraft, 'resume.tex'), 'earlier resume');
  await fs.writeFile(path.join(firstDraft, 'metadata.json'), JSON.stringify({ masterUsed: 'cv.tex' }));
  // A user may have selected the first import's folder as the next archive root.
  config.resumeArchiveRoot = old;
  await activateResumeMaster(config, current);
  const items = await list();
  const active = items.find((item) => item.active);
  const prior = items.find((item) => item.previous);
  const older = items.find((item) => item.id === userSource.id);
  assert.equal(older.kind, 'master');
  assert.equal(older.draftCount, 1);
  assert.equal(older.canDelete, false);
  assert.equal(loadConfig({ dataDir }).previousMasterId, previous.id);
  assert.equal(prior.id, previous.id);
  assert.notEqual(active.id, previous.id);
  assert.equal(active.importedAt, importedAt);
  assert.equal(active.name, 'Sample.tex');
  assert.equal(active.canQuickDelete, false);
  assert.equal(prior.canQuickDelete, true);
  assert.equal((await remove(prior.id, userSource.id)).status, 409);
  assert.equal((await remove(active.id, active.id)).status, 409);
  const draft = path.join(old, 'tailored', 'fictional-job');
  await fs.mkdir(draft, { recursive: true });
  await fs.writeFile(path.join(draft, 'resume.tex'), 'linked draft');
  const changed = await list();
  const linked = changed.find((item) => item.kind === 'draft' && item.masterId === previous.id);
  assert.equal(linked.masterId, previous.id);
  assert.equal(changed.find((item) => item.previous).draftCount, 1);
  assert.equal(changed.find((item) => item.previous).canQuickDelete, false);
  assert.equal(changed.find((item) => item.previous).canDelete, false);
  assert.equal((await remove(previous.id)).status, 409);
  assert.equal((await remove(linked.id, active.id)).status, 409);
  assert.equal((await remove(previous.id, active.id)).status, 409);
  assert.equal(await fs.readFile(path.join(draft, 'resume.tex'), 'utf8'), 'linked draft');
  await fs.unlink(path.join(draft, 'resume.tex'));
  const reviews = path.join(dataDir, 'review-candidates');
  await fs.mkdir(reviews, { recursive: true });
  const pending = path.join(reviews, linked.id + '.json');
  await fs.writeFile(pending, JSON.stringify({ resumeId: linked.id, id: 'pending' }));
  assert.equal((await remove(previous.id, active.id)).status, 409);
  await fs.unlink(pending);
  await fs.writeFile(path.join(old, 'original.pdf'), 'unrelated file');
  assert.equal((await remove(previous.id, active.id)).status, 409);
  await fs.unlink(path.join(old, 'original.pdf'));
  assert.equal((await remove(previous.id, active.id)).status, 200);
  await assert.rejects(fs.access(path.join(old, 'resume.tex')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(original, 'cv.tex'), 'utf8'), 'sample source');
  assert.equal(await fs.readFile(path.join(current, 'resume.tex'), 'utf8'), 'sample source');
  assert.equal((await list()).find((item) => item.active).id, active.id);
});

test('read-only archive loads use only scoped files and preserve editable TeX-only drafts', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-archive-load-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const dataDir = path.join(temp, 'data');
  const resumeRepoDir = path.join(temp, 'workspace');
  const revisionsDir = path.join(temp, 'revisions');
  const legacyDirectory = path.join(revisionsDir, 'city-software-engineer');
  const uneditableDirectory = path.join(resumeRepoDir, 'tailored', 'library-analyst');
  const editableDirectory = path.join(resumeRepoDir, 'tailored', 'community-coordinator');
  await Promise.all([legacyDirectory, uneditableDirectory, editableDirectory].map((directory) => fs.mkdir(directory, { recursive: true })));
  await fs.writeFile(path.join(resumeRepoDir, 'resume.tex'), master('Taylor Example', 'Reviewed community reports.'));
  await fs.writeFile(path.join(legacyDirectory, 'v1.pdf'), '%PDF-1.4\nversion 1');
  await fs.writeFile(path.join(legacyDirectory, 'v1.tex'), 'Legacy source 1');
  await fs.writeFile(path.join(legacyDirectory, 'v1.json'), JSON.stringify({
    version: 1, companyName: 'City', jobTitle: 'Software Engineer', sourceUrl: 'https://city.example.test/jobs/1',
  }));
  await fs.writeFile(path.join(legacyDirectory, 'v3.tex'), 'Legacy source 3 without PDF');
  await fs.writeFile(path.join(uneditableDirectory, 'resume.pdf'), '%PDF-1.4\nstandalone draft');
  await fs.writeFile(path.join(uneditableDirectory, 'job.md'), '# Library — Analyst\n\n**Source:** https://library.example.test/post/5\n\n## Original Job Description\nAnalyze.');
  await fs.writeFile(path.join(editableDirectory, 'resume.tex'), 'Editable source without PDF');
  await fs.writeFile(path.join(editableDirectory, 'metadata.json'), JSON.stringify({
    folderSlug: 'community-coordinator', companyName: 'Community', jobTitle: 'Coordinator',
    sourceUrl: 'https://community.example.test/apply',
  }));
  const { server } = createCompanionServer({ config: { dataDir, resumeRepoDir, revisionsDir } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (url) => {
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    return response.text();
  };
  async function load(id, body = {}) {
    const response = await fetch(`${base}/api/resumes/${id}/load`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    return value;
  }

  const { items } = JSON.parse(await get('/api/resumes'));
  const legacy = items.find(({ kind }) => kind === 'legacy');
  const latest = await load(legacy.id);
  assert.equal(latest.kind, 'draft');
  assert.equal(latest.viewingVersion, 3);
  assert.equal(latest.draft.readOnly, true);
  assert.equal(latest.draft.companyName, 'City');
  assert.equal(latest.draft.jobTitle, 'Software Engineer');
  assert.equal(latest.draft.sourceUrl, 'https://city.example.test/jobs/1');
  assert.equal(legacy.sourceUrl, 'https://city.example.test/jobs/1');
  assert.equal(latest.draft.hasPdf, false);
  assert.equal(latest.draft.downloadUrl, null);
  assert.equal(await get(latest.draft.texUrl), 'Legacy source 3 without PDF');
  assert.ok(!JSON.stringify(latest).includes(temp));
  assert.deepEqual(latest.draft.revisions.map(({ version, hasPdf, hasTex }) => ({ version, hasPdf, hasTex })), [
    { version: 1, hasPdf: true, hasTex: true },
    { version: 3, hasPdf: false, hasTex: true },
  ]);
  const previous = await load(legacy.id, { version: 1 });
  assert.equal(previous.viewingVersion, 1);
  assert.equal(previous.draft.activeVersion, 3);
  assert.equal(previous.draft.activeHasPdf, false);
  assert.equal(previous.draft.hasPdf, true);
  assert.equal(await get(previous.draft.downloadUrl), '%PDF-1.4\nversion 1');
  assert.equal(await get(previous.draft.texUrl), 'Legacy source 1');
  assert.equal(await get(previous.draft.activeTexUrl), 'Legacy source 3 without PDF');

  const uneditable = items.find(({ positionSlug }) => positionSlug === 'library-analyst');
  assert.equal(uneditable.sourceUrl, 'https://library.example.test/post/5');
  const standalone = await load(uneditable.id);
  assert.equal(standalone.draft.readOnly, true);
  assert.equal(standalone.draft.sourceUrl, 'https://library.example.test/post/5');
  assert.equal(standalone.draft.hasTex, false);
  assert.equal(await get(standalone.draft.downloadUrl), '%PDF-1.4\nstandalone draft');
  assert.ok(!JSON.stringify(standalone).includes(temp));
  const blockedRestore = await fetch(`${base}/api/resumes/${uneditable.id}/revisions/1/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(blockedRestore.status, 409);
  assert.match((await blockedRestore.json()).error, /read-only/);

  const editable = items.find(({ positionSlug }) => positionSlug === 'community-coordinator');
  assert.equal(editable.sourceUrl, 'https://community.example.test/apply');
  const inlineTex = await load(editable.id, { version: 1 });
  assert.equal(inlineTex.draft.readOnly, false);
  assert.equal(inlineTex.draft.sourceUrl, 'https://community.example.test/apply');
  const quickViewRes = await fetch(`${base}/api/resumes/${editable.id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: RESUME_EDITOR_ORIGIN },
    body: '{}',
  });
  assert.equal(quickViewRes.status, 200);
  const quickView = await quickViewRes.json();
  assert.equal(quickView.draft.sourceUrl, 'https://community.example.test/apply');
  assert.equal(inlineTex.draft.masterUsed, 'resume.tex');
  assert.equal(inlineTex.draft.hasPdf, false);
  assert.equal(inlineTex.draft.hasTex, true);
  assert.equal(await get(inlineTex.draft.texUrl), 'Editable source without PDF');
});

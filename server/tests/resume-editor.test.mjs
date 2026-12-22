import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { experienceTargets, ExperienceLibrary } from '../experience-library.mjs';
import { overlayExperience, unwrapExperience } from '../experience-overlay.mjs';
import { applyResumeTemplate } from '../../extension/shared/resume-templates.js';
import { createCompanionServer, fetch } from './companion-http-fixture.mjs';
import { RESUME_EDITOR_ORIGIN } from '../resume-editor.mjs';

const MASTER = String.raw`\documentclass{article}
\begin{document}
Fictional Example
\section{Highlights}
\begin{itemize}
\item Trained volunteers.
\item Wrote workshop materials.
\end{itemize}
\section{Experience}
\begin{itemize}
\item Handled inventory.
\end{itemize}
\end{document}
`;
const folderSlug = 'fictional-resume';
const EDITOR = 'editor-fixture-0001';
const renderedPdf = (latex) => Buffer.from('%PDF-1.5\n' + latex);

function successfulCompile(latex, { pageCount = 1 } = {}) {
  return { ok: true, pdf: renderedPdf(latex),
    logSummary: { pageCount, isOnePage: pageCount === 1, hasSevereOverfull: false } };
}

async function start(t, { compiler, prepare, registry = new AgentRegistry() } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-tex-editor-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dataDir = path.join(home, 'data');
  const resumeRepoDir = path.join(home, 'current-resume');
  const draftDir = path.join(resumeRepoDir, 'tailored', folderSlug);
  await fs.mkdir(draftDir, { recursive: true });
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);
  await fs.writeFile(path.join(draftDir, 'resume.tex'), MASTER);
  await prepare?.({ dataDir, masterPath, draftDir });
  const manualTexCompiler = {
    status: async () => ({ ready: true }),
    compile: async ({ latex }) => successfulCompile(latex),
    ...compiler,
  };
  const { server } = createCompanionServer({ config: { dataDir, resumeRepoDir }, registry, manualTexCompiler });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const catalog = await (await fetch(baseUrl + '/api/resumes')).json();
  const draft = catalog.items.find((item) => item.kind === 'draft' && item.workspaceLabel === 'Current resume workspace');
  assert.ok(draft);
  const url = '/api/resumes/' + draft.id;
  const post = (suffix, body, { origin = RESUME_EDITOR_ORIGIN, root = url } = {}) => fetch(baseUrl + root + suffix, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin && { Origin: origin }) },
    body: JSON.stringify(body),
  });
  async function read(version) {
    const response = await post('/editor', { version });
    assert.equal(response.status, 200);
    return response.json();
  }
  function render(base, latex, extra) {
    return post('/editor/render', { editorId: EDITOR, version: base.version, fingerprint: base.fingerprint, latex, ...extra });
  }
  function save(renderId, editorId = EDITOR) {
    return post('/editor/save', { editorId, renderId });
  }
  return { baseUrl, catalog, url, post, read, render, save, draftDir, dataDir, masterPath };
}

test('manual render leaves the archive alone and save publishes the exact PDF with a readable TeX-only baseline', async (t) => {
  const fixture = await start(t);
  const { baseUrl, draftDir, post, read, render, save } = fixture;
  assert.equal((await post('/editor', {}, { origin: null })).status, 403);
  assert.equal((await post('/editor', {}, { origin: 'chrome-extension://aabbccddeeffgghhiijjkkllmmnnoopp' })).status, 403);
  const base = await read();
  assert.equal(base.version, 1);
  assert.equal(base.editable, true);
  const latex = MASTER.replace('Trained volunteers.', 'Led a fictional workshop.');
  const response = await render(base, latex);
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.canSave, true);
  assert.equal(preview.pageCount, 1);
  assert.deepEqual(await fs.readdir(draftDir), ['resume.tex']);
  assert.equal(await fs.readFile(path.join(draftDir, 'resume.tex'), 'utf8'), MASTER);
  assert.equal((await save(preview.renderId, 'other-editor')).status, 410);

  const saved = await save(preview.renderId);
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(result.activeVersion, 2);
  assert.equal(result.activeHasTex, true);
  assert.equal(result.revisions[0].hasPdf, false);
  assert.equal(result.revisions[0].pdfUrl, null);
  assert.deepEqual(Buffer.from(await (await fetch(baseUrl + result.downloadUrl)).arrayBuffer()), Buffer.from(preview.pdfBase64, 'base64'));
  assert.equal(await (await fetch(baseUrl + result.texUrl)).text(), latex);
  const old = await read(1);
  assert.equal(old.latex, MASTER);
  assert.equal(old.editable, true);
  assert.equal((await post('/revisions/1/restore', {})).status, 409);
  assert.equal(await fs.readFile(path.join(draftDir, 'resume.tex'), 'utf8'), latex);
  assert.equal((await (await save(preview.renderId)).json()).activeVersion, 2);
  assert.equal((await post('', {}, { origin: null })).status, 403);
  const details = await (await post('', {})).json();
  assert.equal(details.draft.activeVersion, 2);
  assert.equal(details.draft.updatedAt, result.updatedAt);
});

test('compiler diagnostics and changed source preserve the saved revision', async (t) => {
  const { draftDir, read, render, save } = await start(t, { compiler: {
    compile: async ({ latex }) => latex.includes('INVALID')
      ? { ok: false, diagnostics: [{ line: 4, message: 'Undefined control sequence.', severity: 'error' }] }
      : successfulCompile(latex, { pageCount: latex.includes('MULTIPAGE') ? 2 : 1 }),
  } });
  const base = await read();
  const failed = await render(base, MASTER + '% INVALID');
  assert.equal(failed.status, 422);
  assert.equal((await failed.json()).diagnostics[0].line, 4);
  const overflow = await (await render(base, MASTER + '% MULTIPAGE')).json();
  assert.ok(overflow.pdfBase64);
  assert.equal(overflow.pageCount, 2);
  assert.equal(overflow.canSave, true);

  const editedOutside = MASTER + '% external edit';
  await fs.writeFile(path.join(draftDir, 'resume.tex'), editedOutside);
  const rejected = await save(overflow.renderId);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'RESUME_VERSION_CONFLICT');
  assert.equal(await fs.readFile(path.join(draftDir, 'resume.tex'), 'utf8'), editedOutside);
  assert.deepEqual(await fs.readdir(draftDir), ['resume.tex']);
});

test('a manual multi-page candidate has a separate, reversible target and historical edits stay in the same draft', async (t) => {
  const { read, render, post, url } = await start(t, { compiler: {
    compile: async ({ latex }) => successfulCompile(latex, { pageCount: latex.includes('MULTIPAGE') ? 2 : 1 }),
  } });
  const original = await read();
  const preview = await (await render(original, MASTER + '% MULTIPAGE')).json();
  assert.equal(preview.pageCount, 2);
  assert.equal(preview.pageTarget, 1);
  const applied = await post('/candidate', { action: 'apply', candidateId: preview.candidate.id, pageTarget: 2 });
  assert.equal(applied.status, 200);
  const { draft: saved, revision } = await applied.json();
  assert.equal(saved.resumeId, url.split('/').at(-1));
  assert.equal(saved.pageCount, 2);
  assert.equal(saved.pageTarget, 2);
  assert.equal(saved.isOnePage, false);
  assert.equal(revision.pageTarget, 2);
  assert.equal((await post('/page-target', { pageTarget: 1, baseVersion: saved.activeVersion })).status, 200);
  const old = await read(1);
  const oldEdit = await (await render(old, old.latex + '% historical edit')).json();
  assert.equal(oldEdit.candidate.baseVersion, 2);
  const historical = await post('/candidate', { action: 'apply', candidateId: oldEdit.candidate.id });
  assert.equal(historical.status, 200);
  const { draft } = await historical.json();
  assert.equal(draft.resumeId, saved.resumeId);
  assert.equal(draft.activeVersion, 3);
  assert.equal(draft.pageTarget, 1);
});

test('publish rollback preserves the old archive and permits a retry of the same receipt', async (t) => {
  const { read, render, save, draftDir } = await start(t);
  const base = await read();
  const next = MASTER.replace('Trained volunteers.', 'Updated a fictional bullet.');
  const preview = await (await render(base, next)).json();
  const rename = fs.rename;
  const metadataPath = path.join(await fs.realpath(draftDir), 'metadata.json');
  const mock = t.mock.method(fs, 'rename', async (source, destination) => {
    if (destination === metadataPath) throw new Error('Fixture failed the metadata write.');
    return rename(source, destination);
  });
  assert.ok(!(await save(preview.renderId)).ok);
  mock.mock.restore();
  assert.deepEqual(await fs.readdir(draftDir), ['resume.tex']);
  assert.equal(await fs.readFile(path.join(draftDir, 'resume.tex'), 'utf8'), MASTER);
  const saved = await save(preview.renderId);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).activeVersion, 2);
});

test('isolator readiness gates editing and render receipts are scoped to the resume and time', async (t) => {
  let ready = false;
  const { catalog, post, read, render, save } = await start(t, {
    compiler: { status: async () => ({ ready, reason: 'Sandbox unavailable.' }) },
    prepare: async ({ dataDir }) => {
      const workspace = path.join(dataDir, 'resume', 'resume-100-history');
      const draft = path.join(workspace, 'tailored', folderSlug);
      await fs.mkdir(draft, { recursive: true });
      await fs.writeFile(path.join(workspace, 'resume.tex'), MASTER);
      await fs.writeFile(path.join(draft, 'resume.tex'), MASTER);
    },
  });
  const readonly = await read();
  assert.equal(readonly.editable, false);
  assert.match(readonly.reason, /Sandbox unavailable/);
  assert.equal((await render(readonly, MASTER)).status, 503);
  ready = true;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const base = await read();
  const preview = await (await render(base, MASTER + '% verified draft')).json();
  const other = catalog.items.find((item) => item.kind === 'draft' && item.workspaceLabel !== 'Current resume workspace');
  assert.ok(other);
  const wrong = await post('/editor/save', { editorId: EDITOR, renderId: preview.renderId }, { root: '/api/resumes/' + other.id });
  assert.equal(wrong.status, 410);
  t.mock.timers.tick(15 * 60_000 + 1);
  assert.equal((await save(preview.renderId)).status, 410);
});

test('latest render replaces the same editor request only after the worker exits', async (t) => {
  const entered = Promise.withResolvers();
  const order = [];
  const { read, render } = await start(t, { compiler: {
    compile: async ({ latex, signal }) => {
      if (latex.endsWith('SLOW')) {
        order.push('start first');
        entered.resolve();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        order.push('stop first');
        signal.throwIfAborted();
      }
      order.push('start next');
      return successfulCompile(latex);
    },
  } });
  const base = await read();
  const slow = render(base, MASTER + '% SLOW');
  await entered.promise;
  assert.equal((await render(base, MASTER, { editorId: 'another-editor' })).status, 409);
  const next = render(base, MASTER + '% fresh');
  assert.equal((await slow).status, 409);
  assert.equal((await next).status, 200);
  assert.deepEqual(order, ['start first', 'stop first', 'start next']);
});

test('preview can run during chat while save shares the workspace write reservation', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture',
    async runStructuredPrompt() {
      entered.resolve();
      await release.promise;
      return { data: { intent: 'qa', reply: 'Resume feedback.' } };
    },
  });
  const { post, read, render, save, url } = await start(t, { registry });
  const source = await read();
  const chat = post('', { resumeId: url.split('/').at(-1), agentId: 'fixture', message: 'What could be improved?' },
    { root: '/api/chat' });
  await entered.promise;
  let preview;
  try {
    preview = await (await render(source, source.latex)).json();
    assert.equal(preview.canSave, true);
    assert.equal((await save(preview.renderId)).status, 409);
  } finally {
    release.resolve();
    await (await chat).text();
  }
  assert.equal((await save(preview.renderId)).status, 200);
});

test('manual rendering keeps optional experience local, reports fallback, and rejects changed applied facts', async (t) => {
  let library;
  let entry;
  const text = 'Taught watercolor workshops for youth.';
  const prompts = [];
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture',
    async runStructuredPrompt({ prompt }) {
      prompts.push(prompt);
      return { data: { intent: 'qa', reply: 'This is an editable resume.' } };
    },
  });
  const { read, render, save, post, masterPath } = await start(t, {
    registry,
    compiler: { compile: async ({ latex }) => successfulCompile(latex, {
      pageCount: latex.includes(text) && latex.includes('% overflowing') ? 2 : 1,
    }) },
    prepare: async ({ dataDir, masterPath, draftDir }) => {
      library = new ExperienceLibrary({ dataDir });
      const target = experienceTargets(MASTER).find(({ kind }) => kind === 'overview');
      const view = await library.review(masterPath, MASTER);
      const saved = await library.mutate(masterPath, MASTER, {
        action: 'save', master: view.master, revision: view.revision, text, targetKey: target.key,
      });
      entry = saved.entries[0];
      const applied = overlayExperience({
        entries: [entry], masterLatex: MASTER, latex: MASTER, jobDescription: 'Teach watercolor workshops.',
      });
      assert.ok(applied);
      await fs.writeFile(path.join(draftDir, 'resume.tex'), applied.latex);
    },
  });
  const base = await read();
  assert.equal(base.hasExperience, true);
  assert.equal(base.latex, MASTER);
  const fallback = await (await render(base, MASTER + '% overflowing', { disableExperience: false })).json();
  assert.equal(fallback.experienceStatus, 'overflow');
  assert.equal(fallback.canSave, true);
  const changed = await (await render(base, MASTER.replace('Trained volunteers.', 'Mentored volunteers.'), {
    disableExperience: false, replacesId: fallback.candidate.id,
  })).json();
  assert.equal(changed.experienceStatus, 'target_changed');
  const applied = await (await render(base, MASTER + '% edited elsewhere', {
    disableExperience: false, replacesId: changed.candidate.id,
  })).json();
  assert.equal(applied.experienceStatus, 'applied');
  const revised = await (await save(applied.renderId)).json();
  assert.equal(revised.activeVersion, 2);
  assert.equal(revised.experience.id, entry.id);
  const chat = await post('', { resumeId: revised.resumeId, agentId: 'fixture', editProtocol: 1,
    baseVersion: revised.activeVersion, sessionKey: 'fixture-viewer-chat', messageId: 'fixture-viewer-turn',
    message: 'What can I edit in this resume?' }, { root: '/api/chat' });
  assert.match(await chat.text(), /event: chat/);
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].includes(text) && !prompts[0].includes('paint-it-black-experience'));

  const current = await read();
  const toInvalidate = await (await render(current, current.latex, { disableExperience: false })).json();
  assert.equal(toInvalidate.experienceStatus, 'applied');
  const view = await library.review(masterPath, MASTER);
  await library.mutate(masterPath, MASTER, { action: 'remove', master: view.master, revision: view.revision, id: entry.id });
  const rejected = await save(toInvalidate.renderId);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'RENDER_STALE');
  const disabled = await (await render(current, MASTER, { replacesId: toInvalidate.candidate.id })).json();
  assert.equal(disabled.experienceStatus, 'disabled');
  assert.equal((await save(disabled.renderId)).status, 200);
});

test('template switches and Original preserve the published experience even after library changes', async t => {
  for (const overview of [true, false]) {
    const text = 'Taught watercolor workshops for youth.';
    const source = overview ? MASTER : MASTER.replaceAll('\n', '\r\n');
    let published;
    const { read, render, post, draftDir } = await start(t, {
      prepare: async ({ dataDir, masterPath, draftDir }) => {
        const library = new ExperienceLibrary({ dataDir });
        const view = await library.review(masterPath, MASTER);
        const target = view.targets.find(item => overview ? item.kind === 'overview' : item.slotId === 'B3');
        const saved = await library.mutate(masterPath, MASTER, {
          action: 'save', master: view.master, revision: view.revision, text, targetKey: target.key,
        });
        published = overlayExperience({
          entries: saved.entries, masterLatex: MASTER, latex: source, jobDescription: 'Teach watercolor workshops.',
        }).latex;
        await fs.writeFile(path.join(draftDir, 'resume.tex'), published);
        await library.mutate(masterPath, MASTER, {
          master: view.master, revision: saved.revision, id: saved.entries[0].id,
          ...(overview ? { action: 'save', text: 'Coordinated community events.' } : { action: 'remove' }),
        });
      },
    });
    for (const id of ['harvard', 'opal', 'original']) {
      const base = await read();
      assert.equal(base.hasExperience, true);
      assert.ok(!base.latex.includes(text));
      const latex = applyResumeTemplate(base.latex.replaceAll('\r\n', '\n'), id);
      const preview = await (await render(base, latex, overview ? { disableExperience: false } : {})).json();
      assert.equal(preview.experienceStatus, 'applied');
      const result = await post('/candidate', { action: 'apply', candidateId: preview.candidate.id });
      assert.equal(result.status, 200);
      const { draft } = await result.json();
      assert.equal(draft.experience.text, text);
      const committed = await fs.readFile(path.join(draftDir, 'resume.tex'), 'utf8');
      assert.equal(unwrapExperience(committed).latex, applyResumeTemplate(source, id));
      assert.equal(unwrapExperience(committed).usage.text, text);
      assert.equal(committed.split(text).length, 2);
      assert.deepEqual(Buffer.from(preview.pdfBase64, 'base64'), renderedPdf(committed));
      if (id === 'original') assert.equal(committed, published);
    }
    const original = await read();
    const themed = applyResumeTemplate(original.latex, 'classic');
    const off = await (await render(original, themed, { disableExperience: true })).json();
    assert.equal(off.experienceStatus, 'disabled');
    assert.deepEqual(Buffer.from(off.pdfBase64, 'base64'), renderedPdf(themed));
    const manual = themed.replace('Trained volunteers.', 'Trained 15 volunteers.');
    const changed = await (await render(original, manual, { replacesId: off.candidate.id })).json();
    assert.equal(changed.experienceStatus, 'disabled');
    assert.deepEqual(Buffer.from(changed.pdfBase64, 'base64'), renderedPdf(manual));
  }
});

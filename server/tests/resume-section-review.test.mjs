import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { jobGapConfirmation } from '../../extension/sidepanel/job-gaps.js';
import { reviewDigest } from '../../extension/resume-candidates.js';
import { issuePendingEditToken, discardPendingEdit } from '../structured-edit-confirm.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { experienceTargets, ExperienceLibrary } from '../experience-library.mjs';
import { overlayExperience } from '../experience-overlay.mjs';
import { COMPANION_EXTENSION_ORIGIN, createCompanionServer, fetch } from './companion-http-fixture.mjs';

const MASTER = String.raw`\documentclass{article}
\newcommand{\resumeSubheading}[4]{\textbf{#1}\par #2\par #3\par #4\par}
\begin{document}
Fictional Example
\section{Highlights}
\begin{itemize}
\item Trained volunteers.
\item Wrote workshop materials.
\end{itemize}
\section{Work Experience}
\resumeSubheading{Orchard Pantry}{2023--2025}{Volunteer Lead}{Ontario}
\begin{itemize}
\item Handled inventory.
\end{itemize}
\section{References}
Available upon request.
\end{document}
`;
const SECTION_ROUTE = '/editor/sections';
const EXPERIENCE = 'Taught watercolor workshops for youth.';
const ADD_PROJECTS = { action: 'add', title: 'Community Projects', bullets: ['Documented the seed library.', 'Organized open houses.'] };

function rendered(latex, pageCount = 1) {
  return {
    ok: true,
    pdf: Buffer.from('%PDF-1.5\n' + latex),
    logSummary: { pageCount, isOnePage: pageCount === 1, hasSevereOverfull: false },
  };
}

async function readJson(response, status = 200) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

function sectionId(base, title) {
  const section = base.sections.find((item) => item.title === title);
  assert.ok(section, `Expected section ${title}.`);
  return section.id;
}

async function start(t, { draftLatex = MASTER, prepare, compile = async ({ latex }) => rendered(latex) } = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-section-review-'));
  const dataDir = path.join(temp, 'data');
  const resumeRepoDir = path.join(temp, 'workspace');
  const draftDir = path.join(resumeRepoDir, 'tailored', 'fictional-section-review');
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  const sourcePath = path.join(draftDir, 'resume.tex');
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  await fs.mkdir(draftDir, { recursive: true });
  await fs.writeFile(masterPath, MASTER);
  await fs.writeFile(sourcePath, draftLatex);
  await prepare?.({ dataDir, masterPath, sourcePath });
  const compilations = [];
  const registry = new AgentRegistry();
  const { server } = createCompanionServer({
    config: { dataDir, resumeRepoDir },
    registry,
    manualTexCompiler: {
      status: async () => ({ ready: true }),
      async compile(request) {
        compilations.push(request.latex);
        return compile(request);
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { items } = await readJson(await fetch(origin + '/api/resumes'));
  const draft = items.find((item) => item.kind === 'draft' && item.workspaceLabel === 'Current resume workspace');
  assert.ok(draft);
  const root = '/api/resumes/' + draft.id;
  function post(suffix, body, { signal, paired = true, editorOrigin = COMPANION_EXTENSION_ORIGIN } = {}) {
    return (paired ? fetch : globalThis.fetch)(origin + root + suffix, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(editorOrigin && { Origin: editorOrigin }) },
      body: JSON.stringify(body),
      signal,
    });
  }
  async function asset(url) {
    const response = await fetch(origin + url);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  }
  async function list(version = 1) {
    return readJson(await post(SECTION_ROUTE, { action: 'list', version }));
  }
  function preview({ version, fingerprint }, change, options) {
    return post(SECTION_ROUTE, { action: 'preview', version, fingerprint, change }, options);
  }
  async function pending() {
    return (await readJson(await post('/candidate', { action: 'read' }))).candidate;
  }
  return { origin, draftId: draft.id, registry, dataDir, resumeRepoDir, compilations, masterPath, sourcePath, asset, post, list, preview, pending };
}

test('section changes review the draft, preserve pending work, and apply the exact PDF and TeX', async (t) => {
  const draftOnlyTitle = 'Local References';
  const original = MASTER.replace('{References}', `{${draftOnlyTitle}}`);
  const { post, list, preview, pending, asset, sourcePath, masterPath, compilations } = await start(t, {
    draftLatex: original,
    async compile({ latex }) {
      if (latex.includes('Compiler failure.')) {
        return { ok: false, diagnostics: [{ line: 4, message: 'Section render failed.', severity: 'error' }] };
      }
      return rendered(latex, latex.includes('Community Projects') ? 2 : 1);
    },
  });
  const listRequest = { action: 'list', version: 1 };
  assert.equal((await post(SECTION_ROUTE, listRequest, { paired: false })).status, 401);
  assert.equal((await post(SECTION_ROUTE, listRequest, { editorOrigin: null })).status, 403);
  const base = await list();
  assert.equal(base.editable, true);
  assert.equal(base.version, 1);
  assert.deepEqual(base.sections.map(({ title }) => title), ['Highlights', 'Work Experience', draftOnlyTitle]);

  const { candidate } = await readJson(await preview(base, ADD_PROJECTS));
  assert.equal(candidate.mode, 'manual');
  assert.equal(candidate.baseVersion, 1);
  assert.equal(candidate.pageTarget, 1);
  assert.equal(candidate.pageCount, 2);
  assert.match(candidate.changeSummary.join(' '), /Community Projects/);
  assert.equal((await pending()).id, candidate.id);
  const deletion = await readJson(await post('/delete', {}), 409);
  assert.equal(deletion.code, 'RESUME_REVIEW_EXISTS');
  assert.equal((await pending()).id, candidate.id);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), original);

  const remove = { action: 'remove', sectionId: sectionId(base, draftOnlyTitle) };
  const blocked = await readJson(await preview(base, remove), 409);
  assert.equal(blocked.code, 'RESUME_REVIEW_EXISTS');
  assert.equal(compilations.length, 1);
  const [previewTex] = compilations;
  assert.match(previewTex, /\\section\{Community Projects\}[\s\S]*Documented the seed library\.[\s\S]*Organized open houses\./);
  const reviewed = await asset(candidate.pdfUrl);
  const { draft, revision } = await readJson(await post('/candidate', {
    action: 'apply', candidateId: candidate.id, pageTarget: 2,
  }));
  assert.equal(draft.activeVersion, 2);
  assert.equal(revision.candidateId, candidate.id);
  assert.equal(revision.pageTarget, 2);
  assert.deepEqual(await asset(revision.pdfUrl), reviewed);
  assert.equal((await asset(revision.texUrl)).toString(), previewTex);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), previewTex);
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
  assert.equal(await pending(), null);

  const stale = await readJson(await preview(base, remove), 409);
  assert.equal(stale.code, 'RESUME_VERSION_CONFLICT');
  const historical = await readJson(await post(SECTION_ROUTE, listRequest), 409);
  assert.equal(historical.code, 'RESUME_VERSION_CONFLICT');
  assert.equal(compilations.length, 1);
  const latest = await list(2);
  assert.notEqual(sectionId(latest, draftOnlyTitle), remove.sectionId);
  const { candidate: replacement } = await readJson(await preview(latest, {
    action: 'replace', sectionId: sectionId(latest, draftOnlyTitle), title: 'References', bullets: ['Details available on request.'],
  }));
  const replacementPdf = (await asset(replacement.pdfUrl)).toString();
  assert.match(replacementPdf, /\\section\{References\}[\s\S]*Details available on request\.[\s\S]*\\section\{Community Projects\}/);
  assert.doesNotMatch(replacementPdf, /Available upon request\./);
  await readJson(await post('/candidate', { action: 'discard', candidateId: replacement.id }));
  assert.equal(await pending(), null);
  assert.equal((await list(2)).fingerprint, latest.fingerprint);
  const failure = await readJson(await preview(latest, { action: 'add', title: 'Render Failure', bullets: ['Compiler failure.'] }), 422);
  assert.match(failure.error, /Section render failed/);
  assert.equal(await pending(), null);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), previewTex);
});

test('a page target changed during section compilation invalidates the preview before staging', { timeout: 10_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { post, list, preview, pending, sourcePath } = await start(t, { async compile({ latex }) {
    entered.resolve();
    await finish.promise;
    return rendered(latex);
  } });
  const base = await list();
  const request = preview(base, ADD_PROJECTS);
  try {
    await Promise.race([entered.promise, request.then((response) => {
      assert.fail(`Preview ended before compilation (${response.status}).`);
    })]);
    await readJson(await post('/page-target', { baseVersion: 1, pageTarget: 2 }));
  } finally {
    finish.resolve();
  }
  const conflict = await readJson(await request, 409);
  assert.equal(conflict.code, 'RESUME_VERSION_CONFLICT');
  assert.equal(await pending(), null);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), MASTER);
});

test('a cancelled section compilation cannot stage its PDF', { timeout: 10_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const { list, preview, pending, sourcePath } = await start(t, { async compile({ latex, signal }) {
    const aborted = once(signal, 'abort');
    entered.resolve();
    await aborted;
    cancelled.resolve();
    return rendered(latex);
  } });
  const base = await list();
  const abort = new AbortController();
  const request = preview(base, ADD_PROJECTS, { signal: abort.signal });
  try {
    await Promise.race([entered.promise, request.then((response) => {
      assert.fail(`Preview ended before compilation (${response.status}).`);
    })]);
  } finally {
    abort.abort();
  }
  await assert.rejects(request, { name: 'AbortError' });
  await cancelled.promise;
  assert.equal(await pending(), null);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), MASTER);
});

for (const { type, owner, other } of [
  { type: 'overview', owner: 'Highlights', other: 'Work Experience' },
  { type: 'legacy slot', owner: 'Work Experience', other: 'Highlights' },
]) {
  test(`section review preserves the ${type} experience until its owning section is explicitly edited`, async (t) => {
    let applied;
    const { origin, draftId, post, list, preview, pending, asset, sourcePath, compilations } = await start(t, {
      compile: async ({ latex }) => rendered(latex, latex.includes(EXPERIENCE) && latex.includes('Longer replacement.') ? 2 : 1),
      async prepare({ dataDir, masterPath, sourcePath }) {
        const library = new ExperienceLibrary({ dataDir });
        const target = experienceTargets(MASTER).find((target) => type === 'overview'
          ? target.kind === 'overview' && target.label === owner
          : target.organization === 'Orchard Pantry');
        assert.ok(target);
        const view = await library.review(masterPath, MASTER);
        const saved = await library.mutate(masterPath, MASTER, {
          action: 'save', master: view.master, revision: view.revision,
          targetKey: target.key, text: EXPERIENCE, wordingMode: 'exact',
        });
        applied = overlayExperience({
          entries: saved.entries, masterLatex: MASTER, latex: MASTER,
          jobDescription: 'Teach watercolor workshops to volunteers.',
        });
        assert.ok(applied);
        assert.equal(applied.usage.version, type === 'overview' ? 2 : undefined);
        await fs.writeFile(sourcePath, applied.latex);
      },
    });
    const base = await list();
    assert.deepEqual(base.sections.filter(({ appliedExperience }) => appliedExperience)
      .map(({ title, appliedExperience }) => [title, appliedExperience]), [[owner, EXPERIENCE]]);

    const change = { action: 'replace', sectionId: sectionId(base, other), title: other, bullets: ['Longer replacement.'] };
    const overflow = await readJson(await preview(base, change), 422);
    assert.equal(overflow.code, 'EXPERIENCE_REPLAY_FAILED');
    assert.match(overflow.error, /fit|overflow|page/i);
    assert.equal(compilations.length, 2);
    assert.equal(await pending(), null);
    assert.equal(await fs.readFile(sourcePath, 'utf8'), applied.latex);

    const { candidate } = await readJson(await preview(base, { ...change, bullets: ['Replaced an unrelated section.'] }));
    const previewPdf = (await asset(candidate.pdfUrl)).toString();
    assert.ok(previewPdf.includes(EXPERIENCE));
    assert.match(previewPdf, /Replaced an unrelated section\./);
    const { draft } = await readJson(await post('/candidate', { action: 'apply', candidateId: candidate.id }));
    assert.equal(draft.experience.text, EXPERIENCE);

    const latest = await list(2);
    const editOwner = { sectionId: sectionId(latest, owner),
      ...(type === 'overview'
        ? { action: 'replace', title: owner, bullets: ['Trained volunteers.', 'Wrote workshop materials.'] }
        : { action: 'remove' }) };
    const { candidate: removing } = await readJson(await preview(latest, editOwner));
    assert.ok(removing.changeSummary.join(' ').includes(EXPERIENCE));
    assert.ok(!(await asset(removing.pdfUrl)).toString().includes(EXPERIENCE));
    const { draft: revised } = await readJson(await post('/candidate', { action: 'apply', candidateId: removing.id }));
    assert.equal(revised.activeVersion, 3);
    assert.equal(revised.experience, null);
    const { entries } = await readJson(await fetch(origin + '/api/experiences?resumeId=' + draftId));
    assert.equal(entries[0].text, EXPERIENCE);
  });
}

const GAPS = '/editor/gaps';
const JOB = 'Minimum 5 years of Python experience. English C1 required. Minimum IELTS 7.';
const DRAFT = MASTER.replace('Trained volunteers.', '2 years of Python experience.')
  .replace('Wrote workshop materials.', 'English B2.')
  .replace('{References}', '{Assessments}').replace('Available upon request.', 'IELTS 6.5.');
const scanJob = { action: 'scan', version: 1, pageTarget: 1, jobDescription: JOB };

async function gapPreview(post, actions = ['hide', 'soften']) {
  const { gaps, scanId } = await readJson(await post(GAPS, scanJob));
  assert.equal(gaps.length, 3);
  return { ...scanJob, action: 'preview', scanId, changes: actions.map((action, i) => ({ id: gaps[i].id, action })) };
}

test('job gaps are local, opt-in, and publish exactly the reviewed revision after explicit confirmation', async (t) => {
  const { post, asset, pending, sourcePath, masterPath, compilations, origin } = await start(t, { draftLatex: DRAFT });
  assert.equal((await post(GAPS, scanJob, { paired: false })).status, 401);
  assert.equal((await post(GAPS, scanJob, { editorOrigin: null })).status, 403);
  const { items } = await readJson(await fetch(origin + '/api/resumes'));
  const master = items.find(item => item.kind === 'master');
  const response = await fetch(origin + '/api/resumes/' + master.id + GAPS, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
    body: JSON.stringify(scanJob),
  });
  assert.equal(response.status, 409);
  const scan = await readJson(await post(GAPS, scanJob));
  assert.deepEqual(scan.gaps.map(g => g.kind), ['bullet', 'bullet', 'section']);
  assert.doesNotMatch(JSON.stringify(scan), /Fictional|Orchard|inventory|itemize|masterPath/);
  const request = await gapPreview(post);
  assert.equal(await pending(), null);
  assert.equal(compilations.length, 0);
  for (const changes of [[], [request.changes[0], request.changes[0]], [{ id: 'unknown', action: 'hide' }],
    [{ id: scan.gaps[0].id, action: 'replace', text: '5 years of Python experience.' }]]) {
    await readJson(await post(GAPS, { ...request, changes }), 400);
  }
  assert.equal(compilations.length, 0);
  const { candidate } = await readJson(await post(GAPS, request));
  assert.equal(candidate.review.kind, 'job-gaps');
  assert.doesNotMatch(JSON.stringify(candidate), /Python|English B2|IELTS 6|Minimum/);
  assert.equal((await pending()).id, candidate.id);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), DRAFT);
  const pdf = await asset(candidate.pdfUrl);
  const [tex] = compilations;
  assert.doesNotMatch(tex, /Python|English C1/);
  assert.match(tex, /footnotesize.*English B2/);
  assert.match(tex, /IELTS 6.5/);
  const apply = { action: 'apply', candidateId: candidate.id };
  await readJson(await post('/candidate', apply), 409);
  await readJson(await post('/candidate', { ...apply, confirmJobHash: '0'.repeat(64) }), 409);
  await assert.rejects(jobGapConfirmation(candidate, JOB + ' New role.'), /changed/);
  const pdfHash = await reviewDigest(pdf);
  await assert.rejects(jobGapConfirmation(candidate, JOB, { candidateId: 'older', pdfHash }), /preview/);
  Object.assign(apply, await jobGapConfirmation(candidate, JOB, { candidateId: candidate.id, pdfHash }));
  await readJson(await post('/candidate', { ...apply, confirmPdfHash: '0'.repeat(64) }), 409);
  await readJson(await post('/candidate', { ...apply, pageTarget: 2 }), 409);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), DRAFT);
  const { revision, draft } = await readJson(await post('/candidate', apply));
  assert.equal(draft.activeVersion, 2);
  assert.equal((await readJson(await post('/candidate', apply))).revision.version, 2);
  assert.deepEqual(await asset(revision.pdfUrl), pdf);
  assert.equal((await asset(revision.texUrl)).toString(), tex);
  assert.equal((await asset(draft.revisions.find(r => r.version === 1).texUrl)).toString(), DRAFT);
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
  await readJson(await post(GAPS, scanJob), 409);
  const followUp = await readJson(await post(GAPS, { ...scanJob, version: 2 }));
  assert.equal(followUp.gaps.length, 2);
  assert.equal(followUp.gaps[0].softened, true);
});

test('a job gap review cannot replace a section or chat preview, including while the PDF renders', async (t) => {
  let duringCompile;
  const { post, preview, list, pending, sourcePath, registry, draftId, resumeRepoDir } =
    await start(t, { draftLatex: DRAFT, async compile({ latex }) {
      duringCompile?.();
      return rendered(latex);
    } });
  const request = await gapPreview(post);
  const { candidate } = await readJson(await preview(await list(), ADD_PROJECTS));
  assert.equal((await readJson(await post(GAPS, request), 409)).code, 'RESUME_REVIEW_EXISTS');
  assert.equal((await pending()).id, candidate.id);
  await readJson(await post('/candidate', { action: 'discard', candidateId: candidate.id }));
  const sessionKey = 'fictional-test-session';
  let token;
  const workspace = await fs.realpath(resumeRepoDir);
  duringCompile = () => {
    token = issuePendingEditToken(registry, { sessionKey, workspace, folderSlug: path.basename(path.dirname(sourcePath)),
      masterFilename: 'resume.tex', resumeId: draftId, baseVersion: 1, operations: [{}], overflowOnly: true });
  };
  assert.equal((await readJson(await post(GAPS, request), 409)).code, 'RESUME_REVIEW_EXISTS');
  assert.equal((await readJson(await post(GAPS, scanJob), 409)).code, 'RESUME_REVIEW_EXISTS');
  assert.equal(discardPendingEdit(registry, { token, sessionKey }).discarded, true);
  assert.equal(await pending(), null);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), DRAFT);
});

test('job gap scans invalidate changed evidence, page targets and archived jobs and reject expired confirmation', async (t) => {
  const { post, pending, sourcePath, dataDir, draftId, compilations, asset } = await start(t, { draftLatex: DRAFT });
  const request = await gapPreview(post);
  const jobPath = path.join(path.dirname(sourcePath), 'job.md');
  await readJson(await post(GAPS, { ...request, jobDescription: JOB + ' Updated' }), 409);
  await readJson(await post(GAPS, { ...request, pageTarget: 2 }), 409);
  await fs.writeFile(sourcePath, DRAFT + '\n');
  await readJson(await post(GAPS, request), 409);
  await fs.writeFile(sourcePath, DRAFT);
  await fs.writeFile(jobPath, 'Revised posting');
  await readJson(await post(GAPS, request), 409);
  assert.equal(compilations.length, 0);
  for (const reason of ['job', 'expiry', 'source', 'pages']) {
    const { candidate } = await readJson(await post(GAPS, await gapPreview(post)));
    const displayed = { candidateId: candidate.id, pdfHash: await reviewDigest(await asset(candidate.pdfUrl)) };
    const apply = { action: 'apply', candidateId: candidate.id, ...await jobGapConfirmation(candidate, JOB, displayed) };
    if (reason === 'job') await fs.writeFile(jobPath, 'Changed since staging');
    if (reason === 'source') await fs.writeFile(sourcePath, DRAFT + ' ');
    if (reason === 'pages') await readJson(await post('/page-target', { baseVersion: 1, pageTarget: 2 }));
    if (reason === 'expiry') {
      const filename = path.join(dataDir, 'review-candidates', draftId + '.json');
      const entry = JSON.parse(await fs.readFile(filename, 'utf8'));
      entry.review.expiresAt = Date.now() - 1;
      await fs.writeFile(filename, JSON.stringify(entry));
    }
    assert.equal((await pending()).conflict, true);
    assert.equal((await readJson(await post('/candidate', apply), 409)).code, 'RESUME_VERSION_CONFLICT');
    assert.equal((await pending()).id, candidate.id);
    await readJson(await post('/candidate', { action: 'discard', candidateId: candidate.id }));
    if (reason === 'source') await fs.writeFile(sourcePath, DRAFT);
    assert.equal(await fs.readFile(sourcePath, 'utf8'), DRAFT);
  }
});

test('an overflowing job gap PDF leaves no preview, even if the source is still current', async (t) => {
  const { post, pending, sourcePath } = await start(t, { draftLatex: DRAFT, compile: async ({ latex }) => rendered(latex, 2) });
  assert.equal((await readJson(await post(GAPS, await gapPreview(post)), 422)).code, 'RESUME_PAGE_OVERFLOW');
  assert.equal(await pending(), null);
  assert.equal(await fs.readFile(sourcePath, 'utf8'), DRAFT);
});

test('discarded manual render receipts and corrupted TeX cannot publish over a reviewed gap PDF', async (t) => {
  const { post, pending, sourcePath, dataDir, draftId, asset } = await start(t, { draftLatex: DRAFT });
  const editorId = 'example-editor';
  const { version, fingerprint } = await readJson(await post('/editor', {}));
  const manual = await readJson(await post('/editor/render', { version, fingerprint, editorId, latex: MASTER }));
  await readJson(await post('/candidate', { action: 'discard', candidateId: manual.candidate.id }));
  const { candidate } = await readJson(await post(GAPS, await gapPreview(post)));
  const stale = await readJson(await post('/editor/save', { renderId: manual.renderId, editorId }), 409);
  assert.equal(stale.code, 'RENDER_STALE');
  assert.equal((await pending()).id, candidate.id);
  const displayed = { candidateId: candidate.id, pdfHash: await reviewDigest(await asset(candidate.pdfUrl)) };
  const filename = path.join(dataDir, 'review-candidates', draftId + '.json');
  const entry = JSON.parse(await fs.readFile(filename, 'utf8'));
  await fs.writeFile(filename, JSON.stringify({ ...entry, latex: MASTER }));
  const rejected = await readJson(await post('/candidate', { action: 'apply', candidateId: candidate.id,
    ...await jobGapConfirmation(candidate, JOB, displayed) }), 422);
  assert.equal(rejected.code, 'RESUME_REVIEW_INVALID');
  assert.equal(await fs.readFile(sourcePath, 'utf8'), DRAFT);
});

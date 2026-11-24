import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer } from '../index.mjs';

const FIRST_BULLET = 'Built a Python pipeline for test data.';
const SECOND_BULLET = 'Documented how to reproduce seven checks.';
const LONG_BULLET = `${FIRST_BULLET} ${'Prepared the inputs and documented the verification procedure. '.repeat(140).trim()}`;
const MASTER = String.raw`\documentclass[11pt,letterpaper]{article}
\newcommand{\resumeSubheading}[4]{\textbf{#1}\quad #2\par #3\quad #4\par}
\newcommand{\resumeItem}[1]{\noindent #1\par}
\begin{document}
\textbf{Alex Example}\par
alex@example.test\par
\section{Education}
Example State University, B.S. in Computer Science\par
\section{Experience}
\resumeSubheading{Example Lab}{2025}{Student Assistant}{Maple Bay, Ontario}
\resumeItem{${FIRST_BULLET}}
\resumeItem{${SECOND_BULLET}}
\end{document}
`;
const POSTING = {
  agentId: 'api',
  apiProvider: 'openrouter',
  jobDescription: 'Example Works is hiring a Platform Intern who can automate tests with Python.',
};

function redactLockedFields(tex) {
  return tex
    .replace('Alex Example', String.raw`[PERSON\_NAME]`)
    .replace('alex@example.test', '[EMAIL]')
    .replace('Example State University', String.raw`[PERSON\_NAME] University`)
    .replace('Maple Bay, Ontario', '[ADDRESS]');
}

async function createFixture(t, responses, master = MASTER) {
  const resumeRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-integrity-'));
  t.after(() => fs.rm(resumeRepoDir, { recursive: true, force: true }));
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, master);

  const prompts = [];
  const registry = new AgentRegistry();
  registry.register({
    id: 'api',
    label: 'Mock Direct API',
    async runUnifiedTurn({ prompt, apiConfig }) {
      assert.equal(apiConfig.provider, 'openrouter');
      const response = responses[prompts.length];
      prompts.push(prompt);
      assert.ok(response, 'Unexpected extra provider call');
      return {
        data: {
          intent: 'generate', companyName: 'Example Works', jobTitle: 'Platform Intern',
          tailoredLatex: '', slots: [], ...response,
        },
      };
    },
  });
  const { service } = createCompanionServer({
    config: {
      resumeRepoDir, revisionsDir: path.join(resumeRepoDir, 'revisions'), maxRepairAttempts: 1,
    },
    registry,
  });
  return { service, masterPath, prompts };
}

test('an ordinary generation uses explicit edits and drops redacted slot replacements', async (t) => {
  const cleanEdit = 'Automated test data preparation with a Python pipeline.';
  const { service, masterPath } = await createFixture(t, [{
    slots: [
      { id: 'B1', latex: cleanEdit },
      { id: 'B2', latex: String.raw`Documented seven checks for [PERSON\_NAME].` },
    ],
    tailoredLatex: redactLockedFields(MASTER.replace(FIRST_BULLET, 'Another Python edit.')),
  }]);

  const result = await service.runTailorJob(POSTING);
  assert.equal(result.pageCount, 1);
  const saved = await fs.readFile(result.texPath, 'utf8');
  assert.equal(saved.trim(), MASTER.replace(FIRST_BULLET, cleanEdit).trim());
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
});

test('an ordinary generation recovers safe edits from a redacted full-document response', async (t) => {
  const cleanEdit = 'Automated test data preparation with a Python pipeline.';
  const { service } = await createFixture(t, [{
    tailoredLatex: redactLockedFields(MASTER)
      .replace(FIRST_BULLET, cleanEdit)
      .replace(SECOND_BULLET, 'Documented the seven checks at [ADDRESS].'),
  }]);

  const result = await service.runTailorJob(POSTING);
  assert.equal(result.pageCount, 1);
  assert.equal((await fs.readFile(result.texPath, 'utf8')).trim(), MASTER.replace(FIRST_BULLET, cleanEdit).trim());
});

test('overflow repair uses safe model edits and preserves identity, qualifications, and work history', async (t) => {
  const cleanedBullet = 'Built a Python pipeline to automate test data preparation.';
  const { service, prompts } = await createFixture(t, [
    { slots: [{ id: 'B1', latex: LONG_BULLET }] },
    { tailoredLatex: redactLockedFields(MASTER).replace(FIRST_BULLET, cleanedBullet) },
  ]);

  const result = await service.runTailorJob(POSTING);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Page count is [2-9]/);
  assert.equal(result.repairAttempts, 1);
  assert.equal(result.pageCount, 1);
  assert.equal((await fs.readFile(result.texPath, 'utf8')).trim(), MASTER.replace(FIRST_BULLET, cleanedBullet).trim());
});

test('failed repair does not replace the previous active TeX, PDFs, or revision', async (t) => {
  const { service, prompts } = await createFixture(t, [
    { slots: [{ id: 'B1', latex: 'Built a Python pipeline to prepare repeatable test data.' }] },
    { slots: [{ id: 'B1', latex: LONG_BULLET }] },
    { tailoredLatex: 'Incomplete model response' },
  ]);
  const previous = await service.runTailorJob(POSTING);
  const savedPaths = [previous.texPath, previous.pdfPath, previous.standardPdfPath];
  const before = await Promise.all(savedPaths.map((file) => fs.readFile(file)));

  await assert.rejects(service.runRegenerateJob({
    ...POSTING, folderSlug: previous.folderSlug, feedback: 'Emphasize the Python pipeline',
  }));
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /Page count is [2-9]/);
  const after = await Promise.all(savedPaths.map((file) => fs.readFile(file)));
  assert.deepEqual(after, before);
  assert.equal((await service.listRevisions(previous.folderSlug)).length, 1);
});

test('an explicit section rename is applied locally without sharing resume details', async (t) => {
  const updated = MASTER.replace('\\section{Experience}', '\\section{Professional Experience}');
  const input = { ...POSTING, userPrompt: 'Rename the Experience section to Professional Experience' };
  const { service, prompts } = await createFixture(t, []);

  const result = await service.runTailorJob(input);
  assert.equal(prompts.length, 0);
  assert.equal(result.pageCount, 1);
  assert.equal((await fs.readFile(result.texPath, 'utf8')).trim(), updated.trim());
});

test('chat regeneration does not apply shifted draft bullet IDs to the master', async (t) => {
  const { service } = await createFixture(t, [
    { slots: [{ id: 'B1', latex: 'Documented how to repeat seven checks.' }] },
  ]);
  const result = await service.runTailorJob({ ...POSTING, userPrompt: 'Remove the first bullet' });
  await assert.rejects(service.runChatTurn({
    ...POSTING, folderSlug: result.folderSlug, message: 'Start over from my master',
  }), /Regenerate Fresh/);
  const draft = (await fs.readFile(result.texPath, 'utf8')).trim();
  assert.ok(!draft.includes(FIRST_BULLET));
  assert.ok(draft.includes(SECOND_BULLET));
  assert.equal((await service.listRevisions(result.folderSlug)).length, 1);
});

test('chat saves self-reported Highlights in a new revision and keeps it when a later edit is rejected', async (t) => {
  const oldHighlight = 'Wrote clear lab documentation.';
  const master = MASTER.replace('\\section{Experience}', String.raw`\section{Highlights of Qualifications}
\resumeItem{${oldHighlight}}
\section{Experience}`);
  const editedHighlight = 'Published urban mapping research using GIS and served as a lab assistant for 2+ years.';
  const { service, prompts } = await createFixture(t, [
    { slots: [{ id: 'B2', latex: 'Built a Python pipeline to automate test data preparation.' }] },
    { intent: 'edit', slots: [{ id: 'B1', latex: editedHighlight }] },
    { intent: 'edit', slots: [{ id: 'B2', latex: editedHighlight }] },
  ], master);
  const initial = await service.runTailorJob(POSTING);
  const message = 'I have publication on urban mapping/GIS, served as a lab assistant for more than 2 years. Add that to highlights.';
  const input = {
    ...POSTING, jobDescription: POSTING.jobDescription + ' GIS experience is useful.',
    folderSlug: initial.folderSlug, message,
  };
  const updated = await service.runChatTurn(input);
  assert.equal(updated.activeVersion, 2);
  assert.equal(updated.pageCount, 1);
  assert.match(prompts[1], /CURRENT DRAFT SLOTS/);
  assert.match(prompts[1], /existing Highlights or Summary section/);
  assert.doesNotMatch(prompts[1], /alex@example.test/);
  const saved = await fs.readFile(updated.texPath, 'utf8');
  const pdf = await fs.readFile(updated.pdfPath);
  assert.ok(saved.includes(editedHighlight));
  assert.match(saved, /Built a Python pipeline to automate test data preparation/);
  assert.match(saved, /Example State University, B\.S\. in Computer Science/);
  await assert.rejects(service.runChatTurn(input), { code: 'RESUME_EDITS_REJECTED' });
  assert.equal(await fs.readFile(updated.texPath, 'utf8'), saved);
  assert.deepEqual(await fs.readFile(updated.pdfPath), pdf);
  assert.equal((await service.listRevisions(updated.folderSlug)).length, 2);
});

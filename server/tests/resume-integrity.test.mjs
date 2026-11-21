import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer } from '../index.mjs';

const FIRST_BULLET = 'Built a Python pipeline for test data.';
const SECOND_BULLET = 'Documented how to reproduce seven checks.';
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

async function createFixture(t, responses) {
  const resumeRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-integrity-'));
  t.after(() => fs.rm(resumeRepoDir, { recursive: true, force: true }));
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);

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
    { slots: [{ id: 'B1', latex: String.raw`${FIRST_BULLET}\newpage Explained the test procedure.` }] },
    { tailoredLatex: redactLockedFields(MASTER).replace(FIRST_BULLET, cleanedBullet) },
  ]);

  const result = await service.runTailorJob(POSTING);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Page count is 2/);
  assert.equal(result.repairAttempts, 1);
  assert.equal(result.pageCount, 1);
  assert.equal((await fs.readFile(result.texPath, 'utf8')).trim(), MASTER.replace(FIRST_BULLET, cleanedBullet).trim());
});

test('failed repair does not replace the previous active TeX, PDFs, or revision', async (t) => {
  const { service, prompts } = await createFixture(t, [
    { slots: [{ id: 'B1', latex: 'Built a Python pipeline to prepare repeatable test data.' }] },
    { slots: [{ id: 'B1', latex: String.raw`${FIRST_BULLET}\newpage Explained the test procedure.` }] },
    { tailoredLatex: 'Incomplete model response' },
  ]);
  const previous = await service.runTailorJob(POSTING);
  const savedPaths = [previous.texPath, previous.pdfPath, previous.standardPdfPath];
  const before = await Promise.all(savedPaths.map((file) => fs.readFile(file)));

  await assert.rejects(service.runRegenerateJob({
    ...POSTING, folderSlug: previous.folderSlug, feedback: 'Emphasize the Python pipeline',
  }));
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /Page count is 2/);
  const after = await Promise.all(savedPaths.map((file) => fs.readFile(file)));
  assert.deepEqual(after, before);
  assert.equal((await service.listRevisions(previous.folderSlug)).length, 1);
});

test('a structural request permits clean full-document edits and rejects newly redacted output', async (t) => {
  const updated = MASTER.replace('\\section{Experience}', '\\section{Professional Experience}');
  const input = { ...POSTING, userPrompt: 'Rename the Experience section to Professional Experience' };
  const { service } = await createFixture(t, [
    { tailoredLatex: redactLockedFields(updated) },
    { tailoredLatex: updated },
  ]);

  await assert.rejects(service.runTailorJob(input), /placeholder|redact/i);
  const result = await service.runTailorJob(input);
  assert.equal(result.pageCount, 1);
  assert.equal((await fs.readFile(result.texPath, 'utf8')).trim(), updated.trim());
});

test('chat regeneration does not apply shifted draft bullet IDs to the master', async (t) => {
  const draft = MASTER.replace(`\\resumeItem{${FIRST_BULLET}}\n`, '');
  const { service } = await createFixture(t, [
    { tailoredLatex: draft },
    { slots: [{ id: 'B1', latex: 'Documented how to repeat seven checks.' }] },
  ]);
  const result = await service.runTailorJob({ ...POSTING, userPrompt: 'Remove the first bullet' });
  await assert.rejects(service.runChatTurn({
    ...POSTING, folderSlug: result.folderSlug, message: 'Start over from my master',
  }), /Regenerate Fresh/);
  assert.equal((await fs.readFile(result.texPath, 'utf8')).trim(), draft.trim());
  assert.equal((await service.listRevisions(result.folderSlug)).length, 1);
});

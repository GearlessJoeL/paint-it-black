import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer, fetch } from './companion-http-fixture.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';

const ORIGINAL = 'Organized inventory checklists.';
const HIDDEN = 'Coordinated training workshops for 14 volunteers.';
const CORRECTED = 'Coordinated training workshops for 18 volunteers.';
const MASTER = String.raw`\documentclass{article}
\newcommand{\resumeSubheading}[3]{\noindent\textbf{#1}\quad #2\quad #3\par}
\newcommand{\resumeItem}[1]{\noindent #1\par}
\begin{document}
\textbf{Avery Example}\par
avery@example.test\par
\section{Work Experience}
\resumeSubheading{Orchard Pantry}{2022--2024}{Volunteer Lead}
\resumeItem{${ORIGINAL}}
% \resumeItem{${HIDDEN}}
\resumeSubheading{Harbor Library}{2024--2025}{Desk Assistant}
\resumeItem{Prepared daily desk notes.}
\end{document}
`;

const input = {
  agentId: 'fixture', jobTitle: 'Volunteer Coordinator', companyManual: true, jobTitleManual: true,
  jobDescription: 'Coordinate training workshops for volunteers and prepare daily desk notes.',
};

async function pdfText(result) {
  assert.equal(result.pageCount, 1);
  return (await extractResumePdfText(await fs.readFile(result.pdfPath))).replace(/\s+/g, ' ');
}

test('confirmed experiences persist across jobs and stay out of model prompts and drafts generated after removal', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-experience-integration-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const resumeRepoDir = path.join(dataDir, 'resume');
  await fs.mkdir(resumeRepoDir);
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);
  const prompts = [];
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture CLI',
    async runStructuredPrompt({ prompt }) {
      prompts.push(prompt);
      if (prompt.includes('Move the first entry.')) return { data: { intent: 'qa', slots: [] } };
      return { data: {
        intent: prompt.includes('Refine the desk bullet.') ? 'edit' : 'generate',
        slots: [{ id: 'B2', latex: 'Wrote daily notes for the library desk.' }],
        reply: 'Updated the contact email.', changeSummary: ['Updated the contact email.'],
      } };
    },
  });
  const { server, service } = createCompanionServer({ config: { dataDir, resumeRepoDir }, registry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/experiences`;
  async function review() {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return response.json();
  }
  async function mutate(state, action) {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ master: state.master, revision: state.revision, ...action }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200, payload.error);
    return payload;
  }

  let state = await review();
  const candidate = state.candidates.find(({ source, text }) => source === 'commented-resume' && text === HIDDEN);
  assert.ok(candidate?.targetKey);
  assert.match(state.targets.find(({ key }) => key === candidate.targetKey).label, /Orchard Pantry/);
  assert.deepEqual(state.entries, []);
  const first = await service.runTailorJob({ ...input, companyName: 'First Nonprofit' });
  assert.doesNotMatch(await pdfText(first), /14 volunteers/);
  assert.doesNotMatch(first.changeSummary.join(' '), /Updated the contact email/);

  state = await mutate(state, { action: 'save', candidateId: candidate.id });
  const saved = state.entries[0];
  const secondInput = { ...input, companyName: 'Second Nonprofit' };
  const second = await service.runTailorJob(secondInput);
  // Saved experiences stay in the library for explicit reuse and never silently overwrite master bullets.
  assert.equal(second.experience, null);
  const secondText = await pdfText(second);
  assert.ok(secondText.includes(ORIGINAL));
  assert.doesNotMatch(secondText, /14 volunteers/);
  assert.match(secondText, /avery@example\.test/);

  state = await mutate(state, { action: 'save', id: saved.id, text: CORRECTED });
  assert.equal(state.entries[0].text, CORRECTED);
  const regenerated = await service.runRegenerateJob({
    ...secondInput, folderSlug: second.folderSlug, feedback: 'Refine the desk bullet.',
  });
  assert.equal(regenerated.experience, null);
  assert.ok((await pdfText(regenerated)).includes(ORIGINAL));
  const beforeRefusal = await fs.readFile(regenerated.pdfPath);
  const refused = await service.runRegenerateJob({
    ...secondInput, folderSlug: second.folderSlug, feedback: 'Move the first entry.',
  });
  assert.equal(refused.intent, 'qa');
  assert.deepEqual(await fs.readFile(regenerated.pdfPath), beforeRefusal);

  state = await mutate(state, { action: 'remove', id: saved.id });
  assert.deepEqual(state.entries, []);
  const edited = await service.runChatTurn({
    ...secondInput, folderSlug: second.folderSlug, message: 'Refine the desk bullet.',
  });
  assert.equal(edited.experience, null);
  const updatedText = await pdfText(edited);
  assert.ok(updatedText.includes(ORIGINAL));
  assert.ok(updatedText.includes('Wrote daily notes for the library desk.'));
  assert.doesNotMatch(updatedText, /(?:14|18) volunteers/);
  const revisions = await service.listRevisions(second.folderSlug);
  assert.deepEqual(revisions.map(({ experience }) => experience?.text ?? null), [null, null, null]);
  await service.restoreRevision(second.folderSlug, 1);
  const afterRestore = await service.runChatTurn({
    ...secondInput, folderSlug: second.folderSlug, message: 'Refine the desk bullet.',
  });
  assert.doesNotMatch(await pdfText(afterRestore), /(?:14|18) volunteers/);

  await mutate(state, {
    action: 'save', targetKey: candidate.targetKey, text: 'Coordinated training workshops for volunteers 🌟.',
  });
  const fallback = await service.runTailorJob({ ...input, companyName: 'Third Nonprofit' });
  assert.equal(fallback.experience, null);
  assert.ok((await pdfText(fallback)).includes(ORIGINAL));
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
  assert.equal(prompts.length, 7);
  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /(?:14|18) volunteers|avery@example\.test|paint-it-black-experience/);
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { experienceTargets } from '../experience-library.mjs';
import { experienceProvenance, overlayExperience, unwrapExperience } from '../experience-overlay.mjs';
import { createCompanionServer } from '../index.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';

const MASTER = String.raw`\begin{document}
\section{Highlights}
\begin{itemize}
  \item Prepared public records reports.
  \item Organized service data.
\end{itemize}
\section{Experience}
\resumeSubheading{Harbor Center}{2024}{Coordinator}{Example Town}
\resumeItem{Summarized desk notes.}
\end{document}`;

function apply({ latex = MASTER, target = 'overview', previous } = {}) {
  const selected = experienceTargets(MASTER).find(({ kind, label }) =>
    target === 'overview' ? kind === 'overview' : label.includes('Harbor Center'));
  return overlayExperience({
    entries: [{
      id: 'confirmed-record', text: 'Trained 12 volunteers in archive procedures.', source: 'manual', targetKey: selected.key,
    }],
    masterLatex: MASTER, latex, jobDescription: 'Train volunteers in archive procedures to support the desk.', previous,
  });
}

test('a confirmed overview fact appends a separate reversible bullet and keeps the original list', () => {
  const overlaid = apply();
  assert.equal(overlaid.usage.version, 2);
  assert.match(overlaid.latex, /Organized service data\.\n  \\item Trained 12 volunteers in archive procedures\.\n\\end\{itemize\}/);
  assert.match(overlaid.latex, /Prepared public records reports\./);
  assert.deepEqual(experienceProvenance(overlaid.usage), {
    id: 'confirmed-record', text: 'Trained 12 volunteers in archive procedures.', source: 'manual', label: 'Highlights',
  });
  assert.deepEqual(unwrapExperience(overlaid.latex + '\n'), { latex: MASTER, usage: overlaid.usage });
  assert.throws(() => unwrapExperience(overlaid.latex.replace('Trained 12', 'Trained 13')), /Could not recover/);
  assert.throws(() => unwrapExperience(overlaid.latex.replace('service data.', 'client data.')), /Could not recover/);
});

test('overview replay avoids duplicate facts, ambiguous lists and a changed target section', () => {
  const previous = unwrapExperience(apply().latex);
  const unrelated = MASTER.replace('Summarized desk notes.', 'Prepared desk notes.');
  assert.equal(unwrapExperience(apply({ latex: unrelated, previous }).latex).latex, unrelated);
  const changedSection = MASTER.replace('Organized service data.', 'Reviewed service data.');
  assert.equal(apply({ latex: changedSection, previous }), null);
  const duplicate = MASTER.replace('Organized service data.', 'Trained 12 Volunteers in archive procedures.');
  assert.equal(apply({ latex: duplicate }), null);
  const ambiguous = MASTER.replace(String.raw`\end{itemize}`, String.raw`\end{itemize}
\begin{itemize}
  \item Prepared public reports.
\end{itemize}`);
  assert.equal(apply({ latex: ambiguous }), null);
});

test('old slot trailers still round-trip and a confirmed role survives a unique ordinal shift', () => {
  const earlier = apply({ target: 'role' });
  assert.equal(earlier.usage.version, undefined);
  assert.equal(earlier.usage.slotId, 'B3');
  const previous = unwrapExperience(earlier.latex);
  assert.equal(previous.latex, MASTER);
  const shifted = MASTER.replace('Organized service data.', 'Organized service data.\n  \\item Verified entry logs.');
  const later = apply({ latex: shifted, target: 'role', previous });
  assert.equal(later.usage.slotId, 'B4');
  assert.match(later.latex, /Verified entry logs\./);
  assert.match(later.latex, /\\resumeItem\{Trained 12 volunteers in archive procedures\.\}/);
  assert.equal(unwrapExperience(later.latex).latex, shifted);
  const edited = MASTER.replace('Summarized desk notes.', 'Wrote daily desk notes.');
  assert.equal(apply({ latex: edited, target: 'role', previous }), null);
  const duplicate = MASTER.replace(String.raw`\resumeItem{Summarized desk notes.}`,
    String.raw`\resumeItem{Summarized desk notes.}
\resumeItem{Summarized desk notes.}`);
  assert.equal(apply({ latex: duplicate, target: 'role', previous }), null);
});

test('saved experiences do not silently inject into tailored drafts or chat edits', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-overview-integration-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const masterPath = path.join(workspace, 'resume.tex');
  const master = String.raw`\documentclass{article}
\newcommand{\resumeSubheading}[4]{\noindent\textbf{#1}\quad #2\quad #3\par}
\newcommand{\resumeItem}[1]{\noindent #1\par}
` + MASTER.replace('Summarized desk notes.', 'Prepared weekly desk notes for incoming volunteers.');
  await fs.writeFile(masterPath, master);
  const fact = 'Trained 12 volunteers in archive procedures.';
  const prompts = [];
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture',
    async runStructuredPrompt({ prompt, schema }) {
      prompts.push(prompt);
      assert.doesNotMatch(prompt, /Trained 12 volunteers|paint-it-black-experience/);
      if (!schema.properties.operations) {
        return { data: { slots: [{ id: 'B1', latex: 'Prepared public records reports.' }] } };
      }
      const context = JSON.parse(prompt.split('Targets and candidate evidence:\n')[1].split('\n\nCurrent request source:')[0]);
      const match = context.targets.find(({ text }) => text === 'Prepared weekly desk notes for incoming volunteers.');
      const next = 'Prepared weekly desk notes.';
      return { data: { intent: 'edit', baseRevision: context.revision, operations: [{
        targetId: match.id, operation: 'rewrite_bullet', text: next, derivedMetric: null, facts: [],
      }] } };
    },
  });
  const { service } = createCompanionServer({ config: { resumeRepoDir: workspace, dataDir: path.join(workspace, 'state') }, registry });
  const state = await service.experienceLibrary.review(masterPath, master);
  const targetKey = state.targets.find(({ kind }) => kind === 'overview').key;
  await service.experienceLibrary.mutate(masterPath, master, {
    action: 'save', master: state.master, revision: state.revision, targetKey, text: fact,
  });
  const posting = { agentId: 'fixture', companyName: 'Fictional Archive', jobTitle: 'Archive Assistant',
    companyManual: true, jobTitleManual: true, jobDescription: 'Train volunteers in archive procedures and prepare weekly desk notes.' };
  const initial = await service.runTailorJob(posting);
  assert.equal(initial.experience, null);
  const preview = await service.runChatTurn({ ...posting, folderSlug: initial.folderSlug, editProtocol: 1, baseVersion: 1,
    sessionKey: 'test-overview-chat', messageId: 'test-overview-turn', message: 'Shorten the desk notes bullet.' });
  assert.equal(preview.intent, 'confirm');
  const confirmed = await service.confirmStructuredEdit({ token: preview.confirmToken, sessionKey: 'test-overview-chat' });
  const after = confirmed.result;
  assert.equal(after.activeVersion, 2);
  assert.equal(after.experience, null);
  assert.deepEqual(after.editOutcomes.map(({ status }) => status), ['applied']);
  assert.equal(prompts.length, 2);
  assert.equal(after.pageCount, 1);
  const pdf = await extractResumePdfText(await fs.readFile(after.pdfPath));
  assert.ok(pdf.includes('Prepared weekly desk notes.'));
  assert.ok(!pdf.includes(fact));
});

test('legacy saved notes render as local resume wording, including when replaying an old raw overlay', () => {
  const role = experienceTargets(MASTER).find((target) => target.organization === 'Harbor Center');
  const note = 'at harbor center, I used excel to track supplies. add this to the resume';
  const entry = { id: 'old-chat-note', source: 'chat', targetKey: role.key, text: note };
  const run = (saved, previous) => overlayExperience({ entries: [saved], masterLatex: MASTER, latex: MASTER,
    jobDescription: 'Track supplies with Excel.', previous });
  const old = run({ ...entry, wordingMode: 'exact' });
  assert.match(old.latex, /add this to the resume/);
  for (const previous of [undefined, unwrapExperience(old.latex)]) {
    const next = run(entry, previous);
    assert.equal(next.usage.text, 'Tracked supplies using Excel.');
    assert.match(next.latex, /Harbor Center[\s\S]+Tracked supplies using Excel/);
    assert.doesNotMatch(next.latex, /add this to the resume/);
    assert.equal(unwrapExperience(next.latex).latex, MASTER);
  }
  assert.equal(entry.text, note);
});

test('local experience reuse cannot replace the only current bullet with products relevant to the posting', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-overlay-job-evidence-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const masterPath = path.join(workspace, 'resume.tex');
  const original = 'Automated documentation with the Northstar MCP and ProjectAtlas.';
  const tailored = 'Maintained documentation automation using the Northstar MCP and ProjectAtlas.';
  const libraryFact = 'Built internal automation for engineering teams using ReleaseForge.';
  const master = String.raw`\documentclass{article}
\newcommand{\resumeSubheading}[4]{\noindent\textbf{#1}\quad #2\quad #3\par}
\newcommand{\resumeItem}[1]{\noindent #1\par}
` + MASTER.replace('Summarized desk notes.', original);
  await fs.writeFile(masterPath, master);

  const prompts = [];
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture',
    async runStructuredPrompt({ prompt }) {
      prompts.push(prompt);
      assert.doesNotMatch(prompt, /ReleaseForge|paint-it-black-experience/);
      return { data: { slots: [{ id: 'B3', latex: tailored }] } };
    },
  });
  const { service } = createCompanionServer({
    config: { resumeRepoDir: workspace, dataDir: path.join(workspace, 'state') }, registry,
  });
  const library = await service.experienceLibrary.review(masterPath, master);
  const role = library.targets.find(({ label }) => label.includes('Harbor Center'));
  const saved = await service.experienceLibrary.mutate(masterPath, master, {
    action: 'save', master: library.master, revision: library.revision, targetKey: role.key, text: libraryFact,
  });
  const posting = {
    agentId: 'fixture', jobTitle: 'Integration Engineer', companyManual: true, jobTitleManual: true,
    jobDescription: 'Build internal automation for engineering teams.',
  };

  const unrelatedResult = await service.runTailorJob({ ...posting, companyName: 'Fictional Archive' });
  assert.equal(unrelatedResult.pageCount, 1);
  assert.equal(unrelatedResult.experience, null);
  const previous = unwrapExperience(await fs.readFile(unrelatedResult.texPath, 'utf8'));
  assert.ok(previous.latex.includes(tailored));

  // Direct overlayExperience still protects company/product evidence when invoked explicitly.
  const directOverlay = overlayExperience({
    entries: saved.entries, masterLatex: master, latex: previous.latex,
    companyName: 'Fictional Archive', jobDescription: posting.jobDescription,
  });
  assert.equal(directOverlay.usage.id, saved.entries[0].id);

  for (const { companyName, jobDescription } of [
    { companyName: 'Northstar', jobDescription: posting.jobDescription },
    { companyName: 'Harbor Works', jobDescription: posting.jobDescription + ' Maintain ProjectAtlas integrations.' },
  ]) {
    const result = await service.runTailorJob({ ...posting, companyName, jobDescription });
    assert.equal(result.pageCount, 1);
    assert.equal(result.experience, null);
    const pdf = (await extractResumePdfText(await fs.readFile(result.pdfPath)))
      .replace(/(?<=[A-Za-z])-\s+(?=[A-Za-z])/g, '').replace(/\s+/g, ' ');
    assert.ok(pdf.includes(tailored), pdf);
    assert.doesNotMatch(pdf, /ReleaseForge/);

    const replay = overlayExperience({
      entries: saved.entries, masterLatex: master, latex: previous.latex,
      companyName, jobDescription, previous: unwrapExperience(directOverlay.latex),
    });
    assert.equal(replay, null);
  }
  assert.equal(prompts.length, 3);
  assert.equal(await fs.readFile(masterPath, 'utf8'), master);
});

test('local experience reuse ignores generic filler words and never replaces a more job-relevant role bullet', () => {
  const role = experienceTargets(MASTER).find((target) => target.organization === 'Harbor Center');
  const activeBullet = 'Built low-latency LLM workflows grounding agents on live Confluence runbooks and Jira tickets via MCP.';
  const latex = MASTER.replace('Summarized desk notes.', activeBullet);
  const unrelatedSaved = {
    id: 'terraform-chat-entry',
    source: 'chat',
    targetKey: role.key,
    text: 'Initialized new Kubernetes resources (pods/sidecars) and DynamoDB using Terraform.',
  };

  // Generic JD containing filler words ("new", "resources", "using") but NO Kubernetes/Terraform/DynamoDB:
  // must NOT score >= 2 on filler words and must NOT overwrite the active LLM/runbooks bullet.
  const genericJd = 'Develop scalable new cloud software features and resources using modern engineering workflows, LLM latency tuning, and live runbooks.';
  const genericOverlay = overlayExperience({
    entries: [unrelatedSaved],
    masterLatex: latex,
    latex,
    companyName: 'Acme Corp',
    jobDescription: genericJd,
  });
  assert.equal(genericOverlay, null);

  // Even when a saved bullet shares 2 real domain terms, it must NOT overwrite an active bullet that matches strictly more domain terms.
  const lessRelevantSaved = {
    id: 'less-relevant-entry',
    source: 'manual',
    targetKey: role.key,
    text: 'Deployed latency dashboards and runbooks for backend services.',
  };
  const lessRelevantOverlay = overlayExperience({
    entries: [lessRelevantSaved],
    masterLatex: latex,
    latex,
    companyName: 'Acme Corp',
    jobDescription: 'Optimize latency, runbooks, and LLM workflows for production.',
  });
  assert.equal(lessRelevantOverlay, null);
});

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer } from '../index.mjs';
import { ExperienceLibrary } from '../experience-library.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { saveChatExperience } from '../structured-edit-experiences.mjs';
import { prepareStructuredEdit } from '../structured-edit-plan.mjs';

const MASTER = String.raw`\documentclass{article}
\begin{document}
Rowan Example\par
rowan@example.test\par
\section{Highlights of Qualifications}
\begin{itemize}
\item Prepared documentation for a volunteer program.
\end{itemize}
\section{Work Experience}
\begin{itemize}
\item Organized inventory records for the pantry.
\end{itemize}
\section{Technical Skills}
Spreadsheets
\section{Education}
Fictional State College
\end{document}
`;
const FACT = 'I used GIS for two years.';
const POSTING = {
  agentId: 'fixture',
  companyName: 'Example Works',
  jobTitle: 'Operations Assistant',
  companyManual: true,
  jobTitleManual: true,
  jobDescription: 'Assist with volunteer programs, prepare inventory records and use GIS for logistics.',
  sourceUrl: 'https://example.test/jobs/operations-assistant',
};

function contextFrom(prompt) {
  return JSON.parse(prompt.split('Targets and candidate evidence:\n')[1].split('\n\nCurrent request source:')[0]);
}

async function fixture(t, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-structured-chat-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resumeRepoDir = path.join(home, 'resume');
  await fs.mkdir(resumeRepoDir);
  await fs.writeFile(path.join(resumeRepoDir, 'resume.tex'), options.master || MASTER);
  const state = { calls: 0, answer: null };
  const registry = new AgentRegistry().register({
    id: 'fixture',
    label: 'Fixture',
    async runStructuredPrompt({ prompt, schema }) {
      state.calls += 1;
      if (!schema.properties.operations) {
        return { data: { companyName: POSTING.companyName, jobTitle: POSTING.jobTitle,
          slots: [{ id: 'B1', latex: 'Prepared documentation for a volunteer program.' }] } };
      }
      assert.doesNotMatch(prompt, /rowan@example\.test/);
      return { data: await state.answer(contextFrom(prompt), prompt) };
    },
  });
  const companion = createCompanionServer({ config: { resumeRepoDir, dataDir: path.join(home, 'state'), maxRepairAttempts: 0 }, registry });
  const initial = await companion.service.runTailorJob(POSTING);
  return { ...companion, initial, state };
}

function operation(context, operationName, text, source, claim = text) {
  const target = context.targets.find(({ operation, label }) => operation === operationName &&
    (operation === 'add_skills' || label.includes('Highlights of Qualifications')));
  assert.ok(target, 'The template should offer the requested operation');
  return {
    operation: operationName, targetId: target.id, text, derivedMetric: null,
    facts: [{ sourceId: source.id, quote: source.text, claim }],
  };
}

test('structured targets and evidence retain text after a percentage after removing TeX markup', async () => {
  const latex = `\\textbf{Inventory tooling}, reduced review time by 20\\% with Example~Toolkit.`;
  const masterTex = MASTER.replace('Prepared documentation for a volunteer program.', latex);
  const { context } = await prepareStructuredEdit({
    config: {}, tex: masterTex, masterTex, revisionId: 1, userTurns: [],
    privacy: createResumePrivacy(masterTex), query: '',
  });
  const text = 'Inventory tooling, reduced review time by 20% with Example Toolkit.';
  const rewrite = context.targets.find(({ operation, label }) => operation === 'rewrite_bullet' && label.includes('Highlights'));
  const append = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Highlights'));
  assert.equal(rewrite.text, text);
  assert.equal(append.text, text);
  assert.equal(context.sources.find(({ id }) => id === 'resume:0:' + rewrite.id).text, text);
  assert.doesNotMatch(JSON.stringify(context), /rowan@example\.test/);
});

test('structured chat uses a prior user fact once, appends a bullet and skills, and reports an independent rejection', async (t) => {
  const { service, initial, state, config, registry } = await fixture(t);
  const base = { ...POSTING, editProtocol: 1, sessionKey: 'fixture-chat-123', folderSlug: initial.folderSlug, baseVersion: 1 };
  state.answer = () => ({ intent: 'qa', reply: 'I can use that experience.' });
  await service.runChatTurn({ ...base, messageId: 'fixture-msg-001', message: FACT });
  state.answer = (context) => {
    const source = context.sources.find(({ text }) => text === FACT);
    assert.equal(source.id, 'user:fixture-msg-001');
    assert.equal(context.sources.some(({ text }) => text.includes('invented cloud claim')), false);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        operation(context, 'append_bullet', 'Used GIS for 2 years.', source),
        operation(context, 'add_skills', 'GIS', source),
        operation(context, 'rewrite_bullet', 'Used GIS for 5 years.', source),
      ],
    };
  };

  const updated = await service.runChatTurn({
    ...base, messageId: 'fixture-msg-002', message: '把刚才那段单独加到 Highlights，也把 GIS 补到技能里。',
    history: [{ id: 'invented-history-id', role: 'user', text: 'invented cloud claim' }],
  });
  assert.equal(updated.activeVersion, 2);
  assert.equal(updated.pageCount, 1);
  assert.deepEqual(updated.editOutcomes.map(({ status }) => status), ['applied', 'applied', 'rejected']);
  const tex = await fs.readFile(updated.texPath, 'utf8');
  assert.match(tex, /\\item Prepared documentation for a volunteer program\./);
  assert.match(tex, /\\item Used GIS for 2 years\./);
  assert.match(tex, /Spreadsheets, GIS/);
  assert.match(tex, /rowan@example\.test/);
  assert.match(tex, /Fictional State College/);

  const library = new ExperienceLibrary({ dataDir: config.dataDir });
  const masterPath = path.join(config.resumeRepoDir, 'resume.tex');
  assert.deepEqual(await library.confirmed(masterPath), []);
  const token = updated.editOutcomes[0].saveExperience;
  assert.ok(token);
  const confirmed = await saveChatExperience(registry, { token, sessionKey: base.sessionKey });
  assert.deepEqual(confirmed, { ok: true });
  assert.equal((await library.confirmed(masterPath))[0].text, 'Used GIS for 2 years.');

  const modelCalls = state.calls;
  await assert.rejects(service.runChatTurn({
    ...base, messageId: 'fixture-msg-003', message: 'Edit the old v1 draft.',
  }), { code: 'RESUME_VERSION_CONFLICT' });
  assert.equal(state.calls, modelCalls);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 2);
  assert.equal(await fs.readFile(updated.texPath, 'utf8'), tex);

  state.answer = (context) => {
    assert.ok(context.sources.some(({ kind, text }) => kind === 'experience' && text === 'Used GIS for 2 years.'));
    assert.ok(context.sources.every(({ id }) => id !== 'user:fixture-msg-001'));
    return { intent: 'qa', reply: 'The saved GIS experience is available.' };
  };
  await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-other-chat',
    messageId: 'fixture-msg-006', message: 'Can I use my saved GIS experience for this job?' });
});

test('an append that exceeds one page leaves the original TeX, PDF, and revision in place', async (t) => {
  const master = MASTER.replace('\\begin{document}', '\\setlength{\\textheight}{4.1in}\n\\begin{document}');
  const { service, initial, state } = await fixture(t, { master });
  const wording = 'Prepared ' + 'inventory records and verified supplies for scheduled volunteer shifts '.repeat(37).trimEnd() + '.';
  const message = 'I ' + wording;
  const [oldTex, oldPdf] = await Promise.all([fs.readFile(initial.texPath), fs.readFile(initial.pdfPath)]);
  state.answer = (context) => ({
    intent: 'edit', baseRevision: context.revision,
    operations: [operation(context, 'append_bullet', wording, context.sources.find(({ text }) => text === message))],
  });
  const result = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-overflow-chat', messageId: 'fixture-msg-007',
    folderSlug: initial.folderSlug, baseVersion: 1, message,
  });
  assert.equal(result.intent, 'clarify');
  assert.match(result.reply, /one page/);
  assert.equal(result.editOutcomes[0].status, 'rejected');
  assert.deepEqual(await fs.readFile(initial.texPath), oldTex);
  assert.deepEqual(await fs.readFile(initial.pdfPath), oldPdf);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);
});

test('clarification and intervening changes leave the latest archive revision untouched', async (t) => {
  const { service, initial, state } = await fixture(t);
  const base = { ...POSTING, editProtocol: 1, sessionKey: 'fixture-second-chat', folderSlug: initial.folderSlug, baseVersion: 1 };
  const oldPdf = await fs.readFile(initial.pdfPath);
  state.answer = () => ({
    intent: 'clarify', reply: 'Which existing section should I use?',
    choices: [{ label: 'Highlights', text: 'Use Highlights.' }],
  });
  const clarifying = await service.runChatTurn({ ...base, messageId: 'fixture-msg-004', message: 'Add this somewhere.' });
  assert.equal(clarifying.intent, 'clarify');
  assert.equal(clarifying.editOutcomes[0].choices[0].label, 'Highlights');

  state.answer = (context) => {
    const source = context.sources.find(({ text }) => text.startsWith(FACT));
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [operation(context, 'append_bullet', 'Used GIS for 2 years.', { ...source, text: FACT })],
    };
  };
  const changed = (await fs.readFile(initial.texPath, 'utf8')).replace('Organized inventory', 'Reviewed inventory');
  let wrote = false;
  await assert.rejects(service.runChatTurn({ ...base, messageId: 'fixture-msg-005', message: FACT + ' Add it to Highlights.' }, {
    emit(event, data) {
      if (event === 'stage' && data.step === 'compile') {
        wrote = true;
        writeFileSync(initial.texPath, changed);
      }
    },
  }), { code: 'RESUME_VERSION_CONFLICT' });
  assert.equal(wrote, true);
  assert.deepEqual(await fs.readFile(initial.pdfPath), oldPdf);
  assert.equal(await fs.readFile(initial.texPath, 'utf8'), changed);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);
});

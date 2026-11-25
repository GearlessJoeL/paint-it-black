import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer } from '../index.mjs';
import { ExperienceLibrary } from '../experience-library.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { resumeItemId } from '../resume-workspaces.mjs';
import { saveChatExperience } from '../structured-edit-experiences.mjs';
import { prepareStructuredEdit, tightenTextLocally } from '../structured-edit-plan.mjs';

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
const INFRASTRUCTURE_MASTER = MASTER
  .replace('\\begin{document}', String.raw`\newcommand{\resumeSubheading}[4]{\noindent\textbf{#1}\hfill #2\\#3\hfill #4\par}
\begin{document}`)
  .replace('\\section{Work Experience}', String.raw`\section{Work Experience}
\resumeSubheading{Juniper Lab}{2024}{Infrastructure Intern}{Remote}`)
  .replace('\\item Organized inventory records for the pantry.', String.raw`\item Documented deployment procedures.
\item Reviewed Linux service logs.
\item Maintained Linux build runners.`)
  .replace('Spreadsheets', String.raw`Languages: Python\\
Infrastructure \& DevOps: Docker, Linux`);
const FACT = 'I used GIS for two years.';
const SAVED = 'Built volunteer inventory records for fire safety inspections.';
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
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  const master = options.master || MASTER;
  const dataDir = path.join(home, 'state');
  await fs.writeFile(masterPath, master);
  if (options.confirmed) {
    const library = new ExperienceLibrary({ dataDir });
    const review = await library.review(masterPath, master);
    const target = options.legacySlot
      ? review.targets.find(({ slotId }) => slotId === 'B1')
      : review.targets.find(({ kind }) => kind === 'overview');
    await library.mutate(masterPath, master, {
      action: 'save', master: review.master, revision: review.revision, targetKey: target.key, text: options.confirmed,
    });
  }
  const state = { calls: 0, answer: null, legacyAnswer: null, prompts: [] };
  const registry = new AgentRegistry().register({
    id: 'fixture',
    label: 'Fixture',
    async runStructuredPrompt({ prompt, schema }) {
      state.calls += 1;
      state.prompts.push(prompt);
      if (!schema.properties.operations) {
        if (state.legacyAnswer) return { data: await state.legacyAnswer(prompt, schema) };
        return { data: { companyName: POSTING.companyName, jobTitle: POSTING.jobTitle,
          slots: [{ id: 'B1', latex: 'Prepared documentation for a volunteer program.' }] } };
      }
      assert.doesNotMatch(prompt, /rowan@example\.test/);
      return { data: await state.answer(contextFrom(prompt), prompt) };
    },
  });
  const companion = createCompanionServer({ config: { resumeRepoDir, dataDir, maxRepairAttempts: options.maxRepairAttempts ?? 0 }, registry });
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

  state.answer = (context, prompt) => {
    assert.ok(context.sources.every(({ kind }) => kind !== 'experience'));
    assert.ok(context.sources.every(({ id }) => id !== 'user:fixture-msg-001'));
    assert.doesNotMatch(prompt, /Used GIS for 2 years\./);
    return { intent: 'qa', reply: 'The job posting mentions GIS.' };
  };
  await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-other-chat',
    messageId: 'fixture-msg-006', message: 'Can I use my saved GIS experience for this job?' });
});

test('a follow-up can add a previously stated role fact to the selected bullet and categorized skills', async (t) => {
  const existingBullet = 'Reviewed Linux service logs.';
  const { service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const base = { ...POSTING, editProtocol: 1, sessionKey: 'fixture-work-and-skills', folderSlug: initial.folderSlug, baseVersion: 1 };
  const statement = 'I use Terraform to initialize different resources';
  state.answer = () => ({ intent: 'clarify', reply: 'Which bullet should include this work?' });
  const first = await service.runChatTurn({
    ...base, messageId: 'fixture-work-fact', message: `At Juniper Lab, ${statement}, add this fact into my resume.`,
  });
  assert.equal(first.intent, 'clarify');

  const skillRequest = 'add Terraform to Infrastructure & DevOps skills';
  const followUp = `Add Terraform resource initialization to my second Juniper Lab bullet (Linux service logs) and ${skillRequest}.`;
  const addedFact = 'Initialized resources using Terraform.';
  state.answer = (context, prompt) => {
    const target = context.targets.filter(({ operation, label }) => operation === 'rewrite_bullet' && label.includes('Juniper Lab'))[1];
    const skills = context.targets.find(({ operation, text }) => operation === 'add_skills' && text.startsWith('Infrastructure & DevOps:'));
    assert.equal(target?.text, existingBullet);
    assert.ok(target.roleId);
    assert.ok(skills);
    const original = context.sources.find(({ id }) => id === `resume:0:${target.id}`);
    const prior = context.sources.find(({ id }) => id === 'user:fixture-work-fact');
    const current = context.sources.find(({ id }) => id === 'user:fixture-work-placement');
    assert.equal(prior.roleId, target.roleId);
    assert.equal(original.roleId, target.roleId);
    assert.match(prompt, /give the new fact its own complete sentence in the same bullet/);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        {
          operation: 'rewrite_bullet', targetId: target.id, text: `${existingBullet} ${addedFact}`, derivedMetric: null,
          facts: [
            { sourceId: original.id, quote: existingBullet, claim: existingBullet },
            { sourceId: prior.id, quote: statement, claim: addedFact },
          ],
        },
        {
          operation: 'add_skills', targetId: skills.id, text: 'Terraform', derivedMetric: null,
          facts: [{ sourceId: current.id, quote: skillRequest, claim: 'Terraform' }],
        },
      ],
    };
  };
  const edited = await service.runChatTurn({ ...base, messageId: 'fixture-work-placement', message: followUp });
  assert.equal(edited.activeVersion, 2);
  assert.deepEqual(edited.editOutcomes.map(({ status }) => status), ['applied', 'applied'], JSON.stringify(edited.editOutcomes));
  const latex = await fs.readFile(edited.texPath, 'utf8');
  assert.ok(latex.includes(`\\item ${existingBullet} ${addedFact}`));
  assert.ok(latex.includes(String.raw`Infrastructure \& DevOps: Docker, Linux, Terraform`));
  assert.ok(latex.includes(String.raw`Languages: Python\\`));
  assert.match(latex, /Documented deployment procedures\./);
  assert.match(latex, /Maintained Linux build runners\./);
});

test('structured chat accepts corrected tool names in a supported role bullet and skills', async (t) => {
  const { service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const statement = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB';
  const message = `At Juniper Lab, ${statement}. Add this to the resume.`;
  const wording = 'Initialized new Kubernetes resources (pods and sidecars) and Amazon DynamoDB with Terraform.';
  const skillNames = [['terrafrom', 'Terraform'], ['k8s', 'Kubernetes'], ['dynamoDB', 'Amazon DynamoDB']];
  state.answer = (context) => {
    const source = context.sources.find(({ text }) => text === message);
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const skills = context.targets.find(({ operation, text }) => operation === 'add_skills' && text.startsWith('Infrastructure & DevOps:'));
    assert.ok(source && work && skills);
    assert.equal(source.roleId, work.roleId);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        { operation: 'append_bullet', targetId: work.id, text: wording, derivedMetric: null,
          facts: [{ sourceId: source.id, quote: statement, claim: wording }] },
        { operation: 'add_skills', targetId: skills.id, text: skillNames.map(([, claim]) => claim).join(', '), derivedMetric: null,
          facts: skillNames.map(([quote, claim]) => ({ sourceId: source.id, quote, claim })) },
      ],
    };
  };

  const updated = await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-tool-terms',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-tool-use', message });
  assert.deepEqual(updated.editOutcomes.map(({ status }) => status), ['applied', 'applied'], JSON.stringify(updated.editOutcomes));
  assert.equal(updated.activeVersion, 2);
  assert.equal(updated.pageCount, 1);
  const [latex, pdf] = await Promise.all([fs.readFile(updated.texPath, 'utf8'), fs.readFile(updated.pdfPath)]);
  assert.ok(latex.includes(`\\item ${wording}`));
  assert.ok(latex.includes(String.raw`Infrastructure \& DevOps: Docker, Linux, Terraform, Kubernetes, Amazon DynamoDB`));
  assert.ok(latex.includes('Reviewed Linux service logs.'));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('structured chat saves joined work facts as separate sentences when a skill is already listed', async (t) => {
  const master = INFRASTRUCTURE_MASTER.replace('Docker, Linux', 'Docker, Linux, Terraform');
  const { service, initial, state } = await fixture(t, { master });
  const statement = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB';
  const message = `At Juniper Lab, ${statement}. Add this to the resume.`;
  const existing = 'Reviewed Linux service logs';
  const resources = 'new Kubernetes resources (pods and sidecars) and Amazon DynamoDB using Terraform';
  const added = `initialized ${resources}`;
  const expected = `${existing}. Initialized ${resources}.`;

  state.answer = (context) => {
    const work = context.targets.find(({ operation, text }) => operation === 'rewrite_bullet' && text === `${existing}.`);
    const skills = context.targets.find(({ operation, text }) => operation === 'add_skills' && text.startsWith('Infrastructure & DevOps:'));
    const resume = context.sources.find(({ id }) => id === `resume:0:${work?.id}`);
    const user = context.sources.find(({ text }) => text === message);
    assert.ok(work && skills && resume && user);
    assert.equal(user.roleId, work.roleId);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        {
          operation: 'rewrite_bullet', targetId: work.id, text: `${existing}, and ${added}.`, derivedMetric: null,
          facts: [
            { sourceId: resume.id, quote: resume.text, claim: existing },
            { sourceId: user.id, quote: statement, claim: added },
          ],
        },
        { operation: 'add_skills', targetId: skills.id, text: 'Terraform', derivedMetric: null,
          facts: [{ sourceId: user.id, quote: 'terrafrom', claim: 'Terraform' }] },
      ],
    };
  };

  const updated = await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-joined-work-facts',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-joined-tool-use', message });
  assert.equal(updated.activeVersion, 2, JSON.stringify(updated.editOutcomes));
  assert.equal(updated.pageCount, 1);
  assert.equal(updated.editOutcomes.find(({ operation }) => operation === 'rewrite_bullet')?.status, 'applied');
  const [latex, pdf] = await Promise.all([fs.readFile(updated.texPath, 'utf8'), fs.readFile(updated.pdfPath)]);
  assert.ok(latex.includes(`\\item ${expected}`));
  assert.match(latex, /Documented deployment procedures\./);
  assert.match(latex, /Maintained Linux build runners\./);
  const skillLine = latex.split('\n').find((line) => line.startsWith(String.raw`Infrastructure \& DevOps:`));
  assert.equal(skillLine, String.raw`Infrastructure \& DevOps: Docker, Linux, Terraform`);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('structured chat saves a subjectless follow-up statement under the stated role', async (t) => {
  const { service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const initialization = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB.';
  const monitoring = 'monitored image ACR tier provisioning.';
  const message = `At Juniper Lab, ${initialization} ${monitoring} add this to the resume`;
  const existing = 'Reviewed Linux service logs.';
  const initialized = 'Initialized new Kubernetes resources (pods and sidecars) and Amazon DynamoDB with Terraform.';
  const monitored = 'Monitored image ACR tier provisioning.';
  const wording = `${existing} ${initialized} ${monitored}`;

  state.answer = (context) => {
    const work = context.targets.find(({ operation, text }) => operation === 'rewrite_bullet' && text === existing);
    const resume = context.sources.find(({ id }) => id === `resume:0:${work?.id}`);
    const user = context.sources.find(({ text }) => text === message);
    assert.ok(work && resume && user);
    assert.ok(work.roleId);
    assert.equal(user.roleId, work.roleId);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'rewrite_bullet', targetId: work.id, text: wording, derivedMetric: null,
        facts: [
          { sourceId: resume.id, quote: resume.text, claim: existing },
          { sourceId: user.id, quote: initialization, claim: initialized },
          { sourceId: user.id, quote: monitoring, claim: monitored },
        ],
      }],
    };
  };

  const updated = await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-role-continuation',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-elliptical-work-facts', message });
  assert.equal(updated.activeVersion, 2, JSON.stringify(updated.editOutcomes));
  assert.equal(updated.pageCount, 1);
  assert.deepEqual(updated.editOutcomes.map(({ status }) => status), ['applied']);
  const [latex, pdf] = await Promise.all([fs.readFile(updated.texPath, 'utf8'), fs.readFile(updated.pdfPath)]);
  assert.ok(latex.includes(String.raw`\resumeSubheading{Juniper Lab}{2024}{Infrastructure Intern}{Remote}`));
  assert.ok(latex.includes(`\\item ${wording}`));
  assert.match(latex, /Documented deployment procedures\./);
  assert.match(latex, /Maintained Linux build runners\./);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('typed chat edits the underlying draft while saved experience stays local', async (t) => {
  const { service, initial, state } = await fixture(t, { confirmed: SAVED });
  const base = { ...POSTING, editProtocol: 1, sessionKey: 'fixture-local-experience', folderSlug: initial.folderSlug, baseVersion: 1 };
  const message = 'Add GIS to my Technical Skills.';
  const original = await fs.readFile(initial.texPath, 'utf8');
  assert.ok(original.includes(SAVED));
  assert.equal(initial.experience.text, SAVED);

  state.answer = (context) => ({
    intent: 'edit', baseRevision: context.revision,
    operations: [operation(context, 'add_skills', 'GIS', context.sources.find(({ text }) => text === message))],
  });
  const updated = await service.runChatTurn({ ...base, messageId: 'fixture-overlay-001', message });
  assert.equal(updated.activeVersion, 2);
  assert.equal(updated.pageCount, 1);
  assert.equal(updated.experience.text, SAVED);
  assert.equal(updated.editOutcomes[0].status, 'applied');
  const current = await fs.readFile(initial.texPath, 'utf8');
  assert.match(current, /Spreadsheets, GIS/);
  assert.ok(current.includes(SAVED));
  assert.ok(!(updated.reply + updated.changeSummary.join(' ')).includes(SAVED));
  assert.equal((await service.getTailoredDetails(initial.folderSlug)).experience.text, SAVED);

  const calls = state.calls;
  await assert.rejects(service.runChatTurn({ ...base, messageId: 'fixture-overlay-002', message }), {
    code: 'RESUME_VERSION_CONFLICT',
  });
  assert.equal(state.calls, calls);
  assert.equal(await fs.readFile(initial.texPath, 'utf8'), current);
  assert.ok(state.prompts.every((prompt) => !prompt.includes(SAVED) && !prompt.includes('paint-it-black-experience')));
});

test('legacy chat repairs a draft before restoring its confirmed experience locally', async (t) => {
  const { service, initial, state } = await fixture(t, { confirmed: SAVED, maxRepairAttempts: 1 });
  assert.equal(initial.experience.text, SAVED);
  const original = 'Organized inventory records for the pantry.';
  const tightened = 'Organized pantry inventory records.';
  state.legacyAnswer = (prompt, schema) => {
    if (schema.properties.fixNotes) {
      assert.match(prompt, /Page count is [2-9]/);
      return { slots: [{ id: 'B2', latex: tightened }], fixNotes: ['Tightened the inventory bullet.'] };
    }
    return { intent: 'edit', slots: [{ id: 'B2', latex: (original + ' ').repeat(90).trim() }] };
  };
  const updated = await service.runChatTurn({
    ...POSTING, folderSlug: initial.folderSlug, message: 'Reword the inventory bullet.',
  });
  assert.equal(updated.repairAttempts, 1);
  assert.equal(updated.pageCount, 1);
  assert.equal(updated.experience.text, SAVED);
  const current = await fs.readFile(initial.texPath, 'utf8');
  assert.ok(current.includes(SAVED));
  assert.ok(current.includes(tightened));
  assert.equal(state.prompts.length, 3);
  assert.ok(state.prompts.every((prompt) => !prompt.includes(SAVED) && !prompt.includes('paint-it-black-experience')));
});

test('a confirmed experience cannot cover the result of a typed rewrite in the same slot', async (t) => {
  const { service, initial, state } = await fixture(t, { confirmed: SAVED, legacySlot: true });
  assert.equal(initial.experience.text, SAVED);
  const wording = 'Prepared onboarding guides for volunteer coordinators.';
  const evidence = 'I prepared onboarding guides for volunteer coordinators.';
  state.answer = (context) => ({
    intent: 'edit', baseRevision: context.revision,
    operations: [operation(context, 'rewrite_bullet', wording, {
      ...context.sources.find(({ text }) => text.startsWith(evidence)), text: evidence,
    })],
  });
  const updated = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-rewrite-overlay', messageId: 'fixture-overlay-003',
    folderSlug: initial.folderSlug, baseVersion: 1, message: evidence + ' Rewrite the bullet in Highlights using that.',
  });
  assert.equal(updated.activeVersion, 2);
  assert.equal(updated.editOutcomes[0].status, 'applied');
  assert.equal(updated.experience, null);
  const current = await fs.readFile(initial.texPath, 'utf8');
  assert.ok(current.includes(wording));
  assert.ok(!current.includes(SAVED));
  assert.equal((await service.listRevisions(initial.folderSlug))[0].experience.text, SAVED);
  assert.ok(state.prompts.every((prompt) => !prompt.includes(SAVED)));
});

async function checkOverflowingWorkEdit(t, { dropsMonitoring = false } = {}) {
  const master = INFRASTRUCTURE_MASTER.replace('\\begin{document}', '\\setlength{\\textheight}{5.8in}\n\\begin{document}');
  const { service, initial, state } = await fixture(t, { master, maxRepairAttempts: 1 });
  const usage = 'Terraform for Kubernetes pods and sidecars';
  const verbose = `Used ${'also '.repeat(500)}${usage}.`;
  const brief = `Used ${usage}.`;
  const monitoring = 'Monitored ACR tier provisioning.';
  const usageQuote = `I ${verbose.replace(/^Used/, 'used')}`;
  const monitoringQuote = 'I monitored ACR tier provisioning.';
  const message = `At Juniper Lab, ${usageQuote} ${monitoringQuote} Add these facts to Work Experience.`;
  const [originalTex, firstCompiled] = await Promise.all([fs.readFile(initial.texPath), fs.readFile(initial.pdfPath)]);
  const initialCallCount = state.calls;
  const submit = (text, id) => service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-work-one-page',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: id, message: text });
  const planned = (context, wording, keepMonitoring) => {
    const source = context.sources.find(({ text }) => text === message);
    const target = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    assert.ok(source && target);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{ operation: 'append_bullet', targetId: target.id, text: keepMonitoring ? `${wording} ${monitoring}` : wording,
        derivedMetric: null,
        facts: [
          { sourceId: source.id, quote: usageQuote, claim: wording },
          ...(keepMonitoring ? [{ sourceId: source.id, quote: monitoringQuote, claim: monitoring }] : []),
        ],
      }],
    };
  };
  let originalContext;
  state.answer = (context, prompt) => {
    if (!originalContext) {
      originalContext = context;
      return planned(context, verbose, true);
    }
    assert.equal(context.revision, originalContext.revision);
    assert.deepEqual(context.targets, originalContext.targets);
    assert.match(prompt, /One-page layout retry/);
    return planned(context, brief, !dropsMonitoring);
  };

  let updated = await submit(message, 'fixture-work-overflow');
  assert.equal(state.calls - initialCallCount, 2, updated.reply);
  if (dropsMonitoring) {
    assert.equal(updated.intent, 'clarify');
    const layout = updated.editOutcomes.find(({ kind }) => kind === 'layout');
    assert.equal(layout?.status, 'needs_clarification');
    const feedback = layout.choices.find(({ label }) => label === 'Shorten the additions')?.text;
    assert.ok(feedback?.trim());
    assert.deepEqual(await fs.readFile(initial.texPath), originalTex);
    assert.deepEqual(await fs.readFile(initial.pdfPath), firstCompiled);
    assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);

    state.answer = (context) => {
      assert.ok(context.sources.some(({ text }) => text === feedback));
      return planned(context, brief, true);
    };
    updated = await submit(feedback, 'fixture-one-page-feedback');
    assert.equal(state.calls - initialCallCount, 3);
  }
  assert.equal(updated.activeVersion, 2, updated.reply);
  assert.equal(updated.pageCount, 1);
  assert.equal(updated.repairAttempts, dropsMonitoring ? 0 : 1);
  assert.deepEqual(updated.editOutcomes.map(({ status }) => status), ['applied']);
  const [latex, pdf] = await Promise.all([fs.readFile(updated.texPath, 'utf8'), fs.readFile(updated.pdfPath)]);
  assert.ok(latex.includes(`\\item ${brief} ${monitoring}`));
  assert.ok(latex.includes('Reviewed Linux service logs.'));
  assert.doesNotMatch(latex, /\balso\b/);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.notDeepEqual(pdf, firstCompiled);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 2);
}

test('typed chat shortens an overflowing work edit and saves a verified one-page revision', (t) => {
  return checkOverflowingWorkEdit(t);
});

test('typed chat preserves the current revision until feedback yields a verified one-page edit', (t) => {
  return checkOverflowingWorkEdit(t, { dropsMonitoring: true });
});

test('one natural request integrates a grounded experience into a full resume and saves it in the same turn', async (t) => {
  const existing = 'Reviewed deployment logs for 30 release checks.';
  const master = INFRASTRUCTURE_MASTER
    .replace('\\begin{document}', String.raw`\setlength{\textheight}{6.25in}
\let\originalItemize\itemize
\renewcommand{\itemize}{\originalItemize\setlength{\itemsep}{30pt}}
\begin{document}`)
    .replace('\\item Documented deployment procedures.\n\\item Reviewed Linux service logs.', `\\item ${existing}`)
    .replace('\\section{Technical Skills}', String.raw`\resumeSubheading{Cedar Labs}{2023}{Backend Engineer}{Remote}
\begin{itemize}
\item Maintained internal API services.
\item Coordinated 14 migration tests.
\end{itemize}
\section{Technical Skills}`);
  const { service, initial, state } = await fixture(t, { master, maxRepairAttempts: 1 });
  const quote = 'I built an mcp which can retrieve confluence documents and do further analysis together with deployments data.';
  const message = `at Juniper Lab, ${quote} add that to my resume and rephrase it.`;
  const polished = 'Built an MCP to retrieve Confluence documents and analyze them alongside deployment data.';
  const fitted = 'Built an MCP to retrieve Confluence documents and analyze them with deployment data.';
  assert.equal(initial.pageCount, 1);

  const edits = [];
  state.answer = (context, prompt) => {
    assert.match(prompt, /Prioritize experience with Confluence and deployment data\./);
    const user = context.sources.find(({ text: passage }) => passage === message);
    const isRepair = prompt.includes('One-page layout retry');
    const correctsCitation = prompt.includes('Operations to reword:') && prompt.includes('"correctCitation":true');
    const work = context.targets.find(({ operation, label, text: wording }) => label.includes('Juniper Lab') &&
      (isRepair ? operation === 'rewrite_bullet' && wording === existing : operation === 'append_bullet'));
    assert.ok(work && user);
    const old = context.sources.find(({ id }) => id === `resume:0:${work.id}`);
    const claim = isRepair ? fitted : polished;
    const operation = {
      operation: work.operation, targetId: work.id, text: isRepair ? `${existing} ${claim}` : claim,
      derivedMetric: null, riskLevel: 'low', reviewReason: '',
      facts: [
        ...(isRepair ? [{ sourceId: old.id, quote: existing, claim: existing }] : []),
        { sourceId: user.id, quote: isRepair || correctsCitation ? quote : polished, claim },
      ],
    };
    edits.push(correctsCitation ? 'correct_citation' : operation.operation);
    return { intent: 'edit', baseRevision: context.revision, operations: [operation] };
  };
  const result = await service.runChatTurn({
    ...POSTING, jobDescription: 'Prioritize experience with Confluence and deployment data.',
    editProtocol: 1, folderSlug: initial.folderSlug, baseVersion: 1,
    sessionKey: 'fixture-natural-edit', messageId: 'fixture-integrate-overflow', message,
  });

  assert.deepEqual(edits, ['append_bullet', 'correct_citation', 'rewrite_bullet']);
  assert.equal(result.activeVersion, 2, JSON.stringify(result.editOutcomes));
  assert.equal(result.pageCount, 1);
  assert.equal(result.confirmToken, undefined);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 2);
  const [pdfBytes, latex] = await Promise.all([fs.readFile(result.pdfPath), fs.readFile(result.texPath, 'utf8')]);
  const pdf = (await extractResumePdfText(pdfBytes)).replace(/\s+/g, ' ');
  const workText = pdf.slice(pdf.indexOf('Juniper Lab'), pdf.indexOf('Cedar Labs'));
  assert.ok(workText.includes(existing), pdf);
  assert.ok(workText.includes(fitted), pdf);
  assert.equal(pdf.split(fitted).length, 2);
  assert.doesNotMatch(pdf, /add that to my resume/i);
  assert.match(latex, /\\item Maintained Linux build runners\./);
  assert.match(latex, /\\item Maintained internal API services\.\n\\item Coordinated 14 migration tests\./);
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
  assert.match(result.reply, /one[- ]page/i);
  const layout = result.editOutcomes.find(({ kind }) => kind === 'layout');
  assert.equal(layout?.status, 'needs_clarification');
  assert.ok(layout.choices.some(({ label, text }) => label.trim() && text.trim()));
  assert.ok(result.editOutcomes.some(({ status }) => status === 'rejected'));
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

test('casual technical phrasing auto-applies while cross-language or needs_review edits confirm via one-click endpoint without extra LLM calls', async (t) => {
  const { server, service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const sessionKey = 'fixture-confirm-session-01';
  const base = { ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug, baseVersion: 1 };

  // 1. Casual fragment with technical "without"/"no" phrasing auto-applies immediately.
  const casualMsg = 'Juniper Lab: built redis cache without manual intervention, no downtime if pods restart';
  const casualClaim = 'Built Redis cache with zero manual intervention and no downtime when pods restart.';
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === casualMsg);
    assert.ok(work && user);
    assert.equal(user.roleId, work.roleId);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: casualClaim, derivedMetric: null,
        riskLevel: 'low', reviewReason: '',
        facts: [{ sourceId: user.id, quote: casualMsg, claim: casualClaim }],
      }],
    };
  };
  const v2 = await service.runChatTurn({ ...base, messageId: 'fixture-casual-001', message: casualMsg });
  assert.equal(v2.activeVersion, 2);
  assert.equal(v2.editOutcomes[0].status, 'applied');

  // 2. Cross-language Chinese prompt -> English bullet triggers yellow-light confirmToken, confirmed via POST /api/chat/confirm-edit.
  const zhMsg = '在 Juniper Lab 用 Terraform 搭了 k8s 集群';
  const enClaim = 'Provisioned Kubernetes clusters using Terraform.';
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === zhMsg);
    assert.ok(work && user);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: enClaim, derivedMetric: null,
        riskLevel: 'needs_review', reviewReason: '已将中文描述规范化为英文简历句式，请确认后应用。',
        facts: [{ sourceId: user.id, quote: zhMsg, claim: enClaim }],
      }],
    };
  };
  const pending = await service.runChatTurn({ ...base, baseVersion: 2, messageId: 'fixture-zh-002', message: zhMsg });
  assert.equal(pending.intent, 'confirm');
  assert.ok(pending.confirmToken);
  assert.equal(pending.editOutcomes[0].status, 'needs_confirm');
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 2);

  const callsBeforeConfirm = state.calls;
  const confirmReq = (body) => fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await confirmReq({ token: pending.confirmToken, sessionKey: 'wrong-session-99' })).status, 409);
  const confirmedRes = await confirmReq({ token: pending.confirmToken, sessionKey });
  assert.equal(confirmedRes.status, 200);
  const confirmed = await confirmedRes.json();
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.result.activeVersion, 3);
  assert.equal(confirmed.result.editOutcomes[0].status, 'applied');
  assert.equal(state.calls, callsBeforeConfirm);

  // Idempotent duplicate click does not re-invoke the model or fail.
  const duplicateRes = await confirmReq({ token: pending.confirmToken, sessionKey });
  assert.equal(duplicateRes.status, 200);
  assert.equal((await duplicateRes.json()).result.activeVersion, 3);
  const latestTex = await fs.readFile(confirmed.result.texPath, 'utf8');
  assert.ok(latestTex.includes(`\\item ${casualClaim}`));
  assert.ok(latestTex.includes(`\\item ${enClaim}`));
});

test('confirm tokens bind strictly to their workspace on both first apply and cached retry', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-confirm-workspaces-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspaceA = path.join(root, 'ws-a');
  const workspaceB = path.join(root, 'ws-b');
  const dataDir = path.join(root, 'data');
  await Promise.all([fs.mkdir(workspaceA), fs.mkdir(workspaceB)]);
  await Promise.all([
    fs.writeFile(path.join(workspaceA, 'resume.tex'), INFRASTRUCTURE_MASTER),
    fs.writeFile(path.join(workspaceB, 'resume.tex'), INFRASTRUCTURE_MASTER),
  ]);

  const state = { answer: null };
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture',
    async runStructuredPrompt({ prompt, schema }) {
      if (!schema.properties.operations) {
        return { data: { companyName: POSTING.companyName, jobTitle: POSTING.jobTitle,
          slots: [{ id: 'B1', latex: 'Prepared documentation for a volunteer program.' }] } };
      }
      return { data: await state.answer(contextFrom(prompt)) };
    },
  });

  const initialConfig = { resumeRepoDir: workspaceA, dataDir, maxRepairAttempts: 0 };
  const { server, service, config } = createCompanionServer({ config: initialConfig, registry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const sessionKey = 'fixture-ws-binding-01';
  const initialA = await service.runTailorJob(POSTING);
  const confirmReq = (body) => fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const issueConfirmInA = async (msgId, text) => {
    state.answer = (context) => {
      const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
      const user = context.sources.find(({ text: s }) => s === text);
      return {
        intent: 'edit', baseRevision: context.revision,
        operations: [{
          operation: 'append_bullet', targetId: work.id, text: 'Provisioned Kubernetes clusters using Terraform.',
          derivedMetric: null, riskLevel: 'needs_review', reviewReason: 'Review wording.',
          facts: [{ sourceId: user.id, quote: text, claim: 'Provisioned Kubernetes clusters using Terraform.' }],
        }],
      };
    };
    return service.runChatTurn({
      ...POSTING, editProtocol: 1, sessionKey, folderSlug: initialA.folderSlug,
      baseVersion: 1, messageId: msgId, message: text,
    });
  };

  // Case 1: Switching active workspace before confirm must reject with 409 rather than writing into workspace B.
  const firstPending = await issueConfirmInA('fixture-ws-001', '在 Juniper Lab 用 Terraform 搭了集群');
  assert.equal(firstPending.intent, 'confirm');
  config.resumeRepoDir = workspaceB;
  const switchedFirst = await confirmReq({ token: firstPending.confirmToken, sessionKey });
  assert.equal(switchedFirst.status, 409);
  assert.equal(await fs.readdir(workspaceB).then((files) => files.includes('tailored')), false);

  // Case 2: Confirm succeeds in workspace A; retrying after switching to workspace B still returns workspace A's draft URL.
  config.resumeRepoDir = workspaceA;
  const secondPending = await issueConfirmInA('fixture-ws-002', '在 Juniper Lab 用 Terraform 搭了第二个集群');
  const okFirst = await confirmReq({ token: secondPending.confirmToken, sessionKey });
  assert.equal(okFirst.status, 200);
  const firstBody = await okFirst.json();
  const realA = await fs.realpath(workspaceA);
  const expectedResumeId = resumeItemId('draft', realA, initialA.folderSlug);
  assert.equal(firstBody.result.resumeId, expectedResumeId);

  config.resumeRepoDir = workspaceB;
  const retriedAfterSwitch = await confirmReq({ token: secondPending.confirmToken, sessionKey });
  assert.equal(retriedAfterSwitch.status, 200);
  const retryBody = await retriedAfterSwitch.json();
  assert.equal(retryBody.result.resumeId, expectedResumeId);
  assert.equal(retryBody.result.downloadUrl, `/api/resumes/${expectedResumeId}/pdf?version=2`);

  // Case 3: Restore v1 in workspace A; retrying the v2 confirm still returns the pinned v2 PDF URL (not active v1).
  config.resumeRepoDir = workspaceA;
  await service.restoreRevision(initialA.folderSlug, 1);
  assert.equal(retryBody.result.texUrl, `/api/resumes/${expectedResumeId}/tex?version=2`);
  const v2TexRes = await fetch(baseUrl + retryBody.result.texUrl);
  assert.equal(v2TexRes.status, 200);
  assert.match(await v2TexRes.text(), /Provisioned Kubernetes clusters using Terraform/);
  const v2PdfRes = await fetch(baseUrl + retryBody.result.downloadUrl);
  assert.equal(v2PdfRes.status, 200);
  const v2PdfText = await extractResumePdfText(Buffer.from(await v2PdfRes.arrayBuffer()));
  assert.match(v2PdfText, /Provisioned Kubernetes clusters using Terraform/);
});

test('compression that requires confirmation pauses at v1 instead of auto-saving v2', async (t) => {
  const master = INFRASTRUCTURE_MASTER.replace('\\begin{document}', '\\setlength{\\textheight}{5.8in}\n\\begin{document}');
  const { service, initial, state } = await fixture(t, { master, maxRepairAttempts: 1 });
  const usage = 'Terraform for Kubernetes pods and sidecars';
  const verbose = `Used ${'also '.repeat(500)}${usage}.`;
  const quote = `I ${verbose.replace(/^Used/, 'used')}`;
  const message = `At Juniper Lab, ${quote} Add this to Work Experience.`;
  const concise = `Used ${usage}.`;

  state.answer = (context, prompt) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === message);
    const isRetry = /One-page layout retry/.test(prompt);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: isRetry ? concise : verbose, derivedMetric: null,
        riskLevel: isRetry ? 'needs_review' : 'low',
        reviewReason: isRetry ? 'Shortened wording requires review.' : '',
        facts: [{ sourceId: user.id, quote, claim: isRetry ? concise : verbose }],
      }],
    };
  };

  const result = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-compress-confirm-01',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-cc-001', message,
  });
  assert.equal(result.intent, 'confirm');
  assert.ok(result.confirmToken);
  assert.equal(result.editOutcomes[0].status, 'needs_confirm');
  assert.equal(result.editOutcomes[0].text, concise);
  // Archive remains untouched at v1 until user clicks Apply.
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);

  const applied = await service.confirmStructuredEdit({ token: result.confirmToken, sessionKey: 'fixture-compress-confirm-01' });
  assert.equal(applied.ok, true);
  assert.equal(applied.result.activeVersion, 2);
  assert.equal(applied.result.pageCount, 1);
  assert.equal(applied.result.editOutcomes[0].status, 'applied');
  const pdfText = await extractResumePdfText(await fs.readFile(applied.result.pdfPath));
  assert.match(pdfText, /Used Terraform for Kubernetes pods and sidecars\./);
});

test('first confirm from master prioritizes explicit edit over experience overlay, preserves partial outcomes, and carries chat evidence', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-confirm-first-master-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resumeRepoDir = path.join(home, 'resume');
  const dataDir = path.join(home, 'state');
  await fs.mkdir(resumeRepoDir);
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);

  // Save a legacy slot-bound experience on Highlights (B1) before the chat turn.
  const library = new ExperienceLibrary({ dataDir });
  const review = await library.review(masterPath, MASTER);
  const legacyB1 = review.targets.find(({ slotId }) => slotId === 'B1');
  await library.mutate(masterPath, MASTER, {
    action: 'save', master: review.master, revision: review.revision, targetKey: legacyB1.key, text: SAVED,
  });

  const state = { answer: null };
  const registry = new AgentRegistry().register({
    id: 'fixture', label: 'Fixture',
    async runStructuredPrompt({ prompt }) {
      return { data: await state.answer(contextFrom(prompt)) };
    },
  });
  const { service } = createCompanionServer({ config: { resumeRepoDir, dataDir, maxRepairAttempts: 0 }, registry });

  const sessionKey = 'fixture-first-master-01';
  const zhFact = '我用 Terraform 部署了核心基础设施。';
  const enClaim = 'Deployed core infrastructure using Terraform.';
  state.answer = (context) => {
    const highlights = context.targets.find(({ operation, label }) => operation === 'rewrite_bullet' && label.includes('Highlights'));
    const skills = context.targets.find(({ operation }) => operation === 'add_skills');
    const user = context.sources.find(({ text }) => text === zhFact);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        {
          operation: 'rewrite_bullet', targetId: highlights.id, text: enClaim, derivedMetric: null,
          riskLevel: 'needs_review', reviewReason: 'Translated to English.',
          facts: [{ sourceId: user.id, quote: zhFact, claim: enClaim }],
        },
        {
          operation: 'add_skills', targetId: skills.id, text: 'Rust', derivedMetric: null,
          riskLevel: 'low', reviewReason: '',
          facts: [{ sourceId: user.id, quote: zhFact, claim: 'Rust' }],
        },
      ],
    };
  };

  const pending = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, messageId: 'fixture-fm-001', message: zhFact,
  });
  assert.equal(pending.intent, 'confirm');
  assert.deepEqual(pending.editOutcomes.map(({ status }) => status), ['needs_confirm', 'rejected']);

  // Apply publishes the exact pre-verified receipt; explicit Highlights edit wins over legacy B1 overlay, and rejected outcome stays visible.
  const applied = await service.confirmStructuredEdit({ token: pending.confirmToken, sessionKey });
  assert.equal(applied.ok, true);
  assert.equal(applied.result.activeVersion, 1);
  assert.equal(applied.result.pageCount, 1);
  assert.deepEqual(applied.result.editOutcomes.map(({ status }) => status), ['applied', 'rejected']);
  const pdfText = await extractResumePdfText(await fs.readFile(applied.result.pdfPath));
  assert.ok(pdfText.includes(enClaim), pdfText);
  assert.ok(!pdfText.includes(SAVED), 'Legacy B1 experience must not overwrite explicit edit');

  // Follow-up turn on the newly saved draft still sees the carried-over first-turn user evidence.
  let sawPriorFact = false;
  state.answer = (context) => {
    sawPriorFact = context.sources.some(({ id, text }) => id === 'user:fixture-fm-001' && text === zhFact);
    return { intent: 'qa', reply: 'Seen prior statement.' };
  };
  await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: applied.result.folderSlug,
    baseVersion: 1, messageId: 'fixture-fm-002', message: '把刚才那句再短一点',
  });
  assert.equal(sawPriorFact, true);
});

test('needs_confirm edits fit on one page before emitting the confirm card', async (t) => {
  const master = INFRASTRUCTURE_MASTER.replace('\\begin{document}', '\\setlength{\\textheight}{5.8in}\n\\begin{document}');
  const { service, initial, state } = await fixture(t, { master, maxRepairAttempts: 1 });
  const zhPrompt = '在 Juniper Lab 用 Terraform 搭了 k8s 资源';
  const verbose = `Provisioned ${'also '.repeat(500)}Kubernetes resources using Terraform.`;
  const concise = 'Provisioned Kubernetes resources using Terraform.';
  state.answer = (context, prompt) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === zhPrompt);
    const text = /One-page layout retry/.test(prompt) ? concise : verbose;
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text, derivedMetric: null,
        riskLevel: 'needs_review', reviewReason: '已将中文描述转为英文，请确认。',
        facts: [{ sourceId: user.id, quote: zhPrompt, claim: text }],
      }],
    };
  };

  const pending = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-confirm-fit-01',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-fit-001', message: zhPrompt,
  });
  assert.equal(pending.intent, 'confirm');
  assert.ok(pending.confirmToken);
  assert.equal(pending.editOutcomes[0].text, concise);
  const applied = await service.confirmStructuredEdit({ token: pending.confirmToken, sessionKey: 'fixture-confirm-fit-01' });
  assert.equal(applied.ok, true);
  assert.equal(applied.result.pageCount, 1);
  assert.equal(applied.result.activeVersion, 2);
});

test('duplicate bullet detection blocks same-role duplicates with rewrite choice while allowing cross-role reuse', async (t) => {
  const twoRoleMaster = INFRASTRUCTURE_MASTER.replace(
    '\\item Maintained Linux build runners.\n\\end{itemize}',
    String.raw`\item Maintained Linux build runners.
\end{itemize}
\resumeSubheading{Cedar Labs}{2023}{Backend Engineer}{Remote}
\begin{itemize}
\item Maintained internal API services.
\end{itemize}`,
  );
  const { service, initial, state } = await fixture(t, { master: twoRoleMaster });
  const dupText = 'Reviewed Linux service logs.';
  const sameRoleMsg = `At Juniper Lab, I ${dupText}`;
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === sameRoleMsg);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: dupText, derivedMetric: null,
        riskLevel: 'low', reviewReason: '',
        facts: [{ sourceId: user.id, quote: sameRoleMsg, claim: dupText }],
      }],
    };
  };
  const dupResult = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-dup-01',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-dup-m1', message: sameRoleMsg,
  });
  assert.equal(dupResult.intent, 'clarify');
  assert.equal(dupResult.editOutcomes[0].status, 'needs_clarification');
  assert.equal(dupResult.editOutcomes[0].kind, 'duplicate');
  assert.equal(dupResult.editOutcomes[0].choices[0].label, 'Rewrite existing bullet');
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);

  const otherRoleMsg = `At Cedar Labs, I ${dupText}`;
  state.answer = (context) => {
    const cedar = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Cedar Labs'));
    const user = context.sources.find(({ text }) => text === otherRoleMsg);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: cedar.id, text: dupText, derivedMetric: null,
        riskLevel: 'low', reviewReason: '',
        facts: [{ sourceId: user.id, quote: otherRoleMsg, claim: dupText }],
      }],
    };
  };
  const okOtherRole = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-dup-01',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-dup-m2', message: otherRoleMsg,
  });
  assert.equal(okOtherRole.activeVersion, 2);
  assert.equal(okOtherRole.editOutcomes[0].status, 'applied');
});

test('follow-up factual correction inherits single thread role without repeating the company name', async (t) => {
  const { service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const sessionKey = 'fixture-thread-role-01';
  const turn1 = 'At Juniper Lab, I managed 2 clusters and 5 tables.';
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === turn1);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: 'Managed 2 clusters and 5 tables.', derivedMetric: null,
        riskLevel: 'low', reviewReason: '',
        facts: [{ sourceId: user.id, quote: turn1, claim: 'Managed 2 clusters and 5 tables.' }],
      }],
    };
  };
  const v2 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-tr-01', message: turn1,
  });
  assert.equal(v2.activeVersion, 2);

  const turn2 = 'Actually I misspoke earlier — I managed 5 clusters and 2 tables.';
  let inheritedRoleId = null;
  let expectedRoleId = null;
  state.answer = (context) => {
    const bullet = context.targets.find(({ operation, text }) => operation === 'rewrite_bullet' && text.includes('2 clusters'));
    const user2 = context.sources.find(({ text }) => text === turn2);
    inheritedRoleId = user2?.roleId;
    expectedRoleId = bullet?.roleId;
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'rewrite_bullet', targetId: bullet.id, text: 'Managed 5 clusters and 2 tables.', derivedMetric: null,
        riskLevel: 'low', reviewReason: '',
        facts: [{ sourceId: user2.id, quote: 'I managed 5 clusters and 2 tables.', claim: 'Managed 5 clusters and 2 tables.' }],
      }],
    };
  };
  const v3 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-tr-02', message: turn2,
  });
  assert.equal(inheritedRoleId, expectedRoleId);
  assert.equal(v3.activeVersion, 3);
  const tex = await fs.readFile(v3.texPath, 'utf8');
  assert.ok(tex.includes('Managed 5 clusters and 2 tables.'));
});

test('inline preview-confirm edit, discard-confirm, and repreviewOnLatest work with zero extra LLM calls', async (t) => {
  const { server, service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const sessionKey = 'fixture-inline-preview-01';
  const postJson = (route, body) => fetch(baseUrl + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const zhMsg = '在 Juniper Lab 用 Terraform 搭了 k8s 资源';
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === zhMsg);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: 'Provisioned Kubernetes resources with Terraform.', derivedMetric: null,
        riskLevel: 'needs_review', reviewReason: 'Translated to English.',
        facts: [{ sourceId: user.id, quote: zhMsg, claim: 'Provisioned Kubernetes resources with Terraform.' }],
      }],
    };
  };
  const pending1 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-ip-01', message: zhMsg,
  });
  assert.equal(pending1.intent, 'confirm');
  const opId = pending1.editOutcomes[0].operationId;
  assert.ok(opId);
  const callsAfterTurn1 = state.calls;

  // 1. User edits wording inline and re-previews (0 LLM calls), then applies.
  const customWording = 'Built K8s infrastructure using Terraform.';
  const previewRes = await postJson('/api/chat/preview-confirm', {
    token: pending1.confirmToken, sessionKey, edits: [{ operationId: opId, text: customWording }],
  });
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json();
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.overflow, false);
  assert.equal(previewBody.editOutcomes[0].text, customWording);
  assert.equal(state.calls, callsAfterTurn1);

  assert.notEqual(previewBody.confirmToken, pending1.confirmToken);
  const previewRetry = await postJson('/api/chat/preview-confirm', {
    token: pending1.confirmToken, sessionKey, edits: [{ operationId: opId, text: customWording }],
  });
  assert.deepEqual(await previewRetry.json(), previewBody);
  const staleCard = await postJson('/api/chat/confirm-edit', { token: pending1.confirmToken, sessionKey });
  assert.equal(staleCard.status, 409);
  assert.equal((await staleCard.json()).code, 'RESUME_PREVIEW_SUPERSEDED');
  const confirmRes = await postJson('/api/chat/confirm-edit', { token: previewBody.confirmToken, sessionKey });
  assert.equal(confirmRes.status, 200);
  const confirmBody = await confirmRes.json();
  assert.equal(confirmBody.result.activeVersion, 2);
  assert.equal(state.calls, callsAfterTurn1);
  const pdfText = await extractResumePdfText(await fs.readFile(confirmBody.result.pdfPath));
  assert.ok(pdfText.includes(customWording), pdfText);

  // 2. Discard invalidates pending token.
  const pending2 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-ip-02', message: '在 Juniper Lab 监控了镜像推送',
  });
  assert.equal(pending2.intent, 'confirm');
  const discardRes = await postJson('/api/chat/discard-confirm', { token: pending2.confirmToken, sessionKey });
  assert.equal(discardRes.status, 200);
  assert.equal((await discardRes.json()).discarded, true);
  assert.equal((await postJson('/api/chat/confirm-edit', { token: pending2.confirmToken, sessionKey })).status, 409);

  // 3. Stale draft conflict -> repreviewOnLatest re-anchors candidate wording on latest draft and applies cleanly.
  const pending3 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-ip-03', message: '在 Juniper Lab 写了告警脚本',
  });
  assert.equal(pending3.intent, 'confirm');
  // Intervening edit advances draft to v3.
  const intervening = 'At Juniper Lab, I added CI lint checks.';
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const user = context.sources.find(({ text }) => text === intervening);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: 'Added CI lint checks.', derivedMetric: null,
        riskLevel: 'low', reviewReason: '',
        facts: [{ sourceId: user.id, quote: intervening, claim: 'Added CI lint checks.' }],
      }],
    };
  };
  const v3 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-ip-04', message: intervening,
  });
  assert.equal(v3.activeVersion, 3);
  const callsBeforeLatest = state.calls;

  const conflictRes = await postJson('/api/chat/confirm-edit', { token: pending3.confirmToken, sessionKey });
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).code, 'RESUME_VERSION_CONFLICT');

  const repreviewLatest = await postJson('/api/chat/preview-confirm', {
    token: pending3.confirmToken, sessionKey, repreviewOnLatest: true,
  });
  assert.equal(repreviewLatest.status, 200);
  const latestPreview = await repreviewLatest.json();
  assert.equal(latestPreview.ok, true);
  const appliedLatest = await postJson('/api/chat/confirm-edit', { token: latestPreview.confirmToken, sessionKey });
  assert.equal(appliedLatest.status, 200);
  const latestBody = await appliedLatest.json();
  assert.equal(latestBody.result.activeVersion, 4);
  assert.equal(state.calls, callsBeforeLatest);
  const latestTex = await fs.readFile(latestBody.result.texPath, 'utf8');
  assert.ok(latestTex.includes('Added CI lint checks.'));
  assert.ok(latestTex.includes('Provisioned Kubernetes resources with Terraform.'));
});

test('partial multi-item apply saves selected item, preserves remaining and rejected outcomes, and applies remainder via follow-up token', async (t) => {
  const { server, service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const sessionKey = 'fixture-partial-apply-01';
  const msg = '在 Juniper Lab 用 Terraform 搭了集群，并加 Rust 到技能，顺便写一下我做过 Go';
  state.answer = (context) => {
    const work = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Juniper Lab'));
    const skills = context.targets.find(({ operation }) => operation === 'add_skills');
    const highlights = context.targets.find(({ operation, label }) => operation === 'append_bullet' && label.includes('Highlights'));
    const user = context.sources.find(({ text }) => text === msg);
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        {
          operation: 'append_bullet', targetId: work.id, text: 'Provisioned clusters using Terraform.', derivedMetric: null,
          riskLevel: 'needs_review', reviewReason: 'Translated work bullet.',
          facts: [{ sourceId: user.id, quote: msg, claim: 'Provisioned clusters using Terraform.' }],
        },
        {
          operation: 'add_skills', targetId: skills.id, text: 'Rust', derivedMetric: null,
          riskLevel: 'needs_review', reviewReason: 'Confirm adding Rust.',
          facts: [{ sourceId: user.id, quote: msg, claim: 'Rust' }],
        },
        {
          operation: 'append_bullet', targetId: highlights.id, text: 'Led 200 engineers on GraphQL.', derivedMetric: null,
          riskLevel: 'low', reviewReason: '',
          facts: [{ sourceId: user.id, quote: msg, claim: 'Led 200 engineers on GraphQL.' }],
        },
      ],
    };
  };
  const pending = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-pa-01', message: msg,
  });
  assert.equal(pending.intent, 'confirm');
  assert.deepEqual(pending.editOutcomes.map(({ status }) => status), ['needs_confirm', 'needs_confirm', 'rejected']);
  const [opWork, opSkill] = pending.editOutcomes.map(({ operationId }) => operationId);
  assert.ok(opWork && opSkill);
  const callsBeforeApply = state.calls;

  // Apply only the work bullet first.
  const firstSelection = { token: pending.confirmToken, sessionKey, selectedOperationIds: [opWork] };
  const disconnect = new AbortController();
  const metadataPath = path.join(path.dirname(initial.texPath), 'metadata.json');
  const rename = fs.rename.bind(fs);
  const publish = t.mock.method(fs, 'rename', async (from, to) => {
    const result = await rename(from, to);
    if (to === metadataPath) disconnect.abort();
    return result;
  });
  // Disconnect at the commit boundary. A retry must recover the successful
  // selection and the remaining card without writing a second revision.
  const applied = await service.confirmStructuredEdit(firstSelection, { signal: disconnect.signal });
  publish.mock.restore();
  assert.equal(disconnect.signal.aborted, true);
  const firstRes = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(firstSelection),
  });
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json();
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.result.activeVersion, 2);
  assert.deepEqual(firstBody.result.editOutcomes.map(({ status }) => status), ['applied', 'needs_confirm', 'rejected']);
  assert.ok(firstBody.remainingConfirmToken);
  assert.equal(firstBody.remainingConfirmToken, applied.remainingConfirmToken);
  const changedSelection = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...firstSelection, selectedOperationIds: [opSkill] }),
  });
  assert.equal(changedSelection.status, 409);
  const v2Tex = await fs.readFile(firstBody.result.texPath, 'utf8');
  assert.ok(v2Tex.includes('Provisioned clusters using Terraform.'));
  assert.ok(!v2Tex.includes('Rust'));

  // Now apply the remaining Rust skill using remainingConfirmToken (0 extra LLM calls).
  const secondRes = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: firstBody.remainingConfirmToken, sessionKey }),
  });
  assert.equal(secondRes.status, 200);
  const secondBody = await secondRes.json();
  assert.equal(secondBody.ok, true);
  assert.equal(secondBody.result.activeVersion, 3);
  assert.deepEqual(secondBody.result.editOutcomes.map(({ status }) => status), ['applied', 'applied', 'rejected']);
  assert.equal(state.calls, callsBeforeApply);
  const v3Tex = await fs.readFile(secondBody.result.texPath, 'utf8');
  assert.ok(v3Tex.includes('Provisioned clusters using Terraform.'));
  assert.ok(v3Tex.includes('Rust'));
});

test('overflow card lets user shorten wording or trim another bullet in place and apply on one page without extra LLM calls', async (t) => {
  const tightMaster = MASTER.replace('\\begin{document}', '\\setlength{\\textheight}{4.1in}\n\\begin{document}');
  const { server, service, initial, state } = await fixture(t, { master: tightMaster, maxRepairAttempts: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const sessionKey = 'fixture-overflow-edit-01';
  const wording = 'Prepared ' + 'inventory records and verified supplies for scheduled volunteer shifts '.repeat(37).trimEnd() + '.';
  const message = 'I ' + wording;
  state.answer = (context) => ({
    intent: 'edit', baseRevision: context.revision,
    operations: [operation(context, 'append_bullet', wording, context.sources.find(({ text }) => text === message))],
  });
  const overflowRes = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-oe-01', message,
  });
  assert.equal(overflowRes.intent, 'clarify');
  assert.equal(overflowRes.overflowEditable, true);
  assert.ok(overflowRes.confirmToken);
  assert.ok(overflowRes.overflowCandidates?.length === 1);
  assert.ok(overflowRes.shortenTargets?.length >= 1);
  const callsAfterOverflow = state.calls;

  // Direct confirm before fitting must be rejected with 409.
  const directApply = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: overflowRes.confirmToken, sessionKey }),
  });
  assert.equal(directApply.status, 409);

  // User shortens the addition AND trims an existing bullet via preview-confirm -> fits on 1 page -> applies cleanly.
  const shortenTarget = overflowRes.shortenTargets[0];
  const shortAddition = 'Prepared inventory records for volunteer shifts.';
  const shorterExisting = 'Prepared documentation for volunteers.';
  const opId = overflowRes.overflowCandidates[0].operationId;
  const invalidPreview = await fetch(baseUrl + '/api/chat/preview-confirm', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: overflowRes.confirmToken, sessionKey,
      edits: [{ operationId: opId, text: 'Prepared records.\nVerified supplies.' }] }),
  });
  assert.equal(invalidPreview.status, 422);
  assert.equal((await invalidPreview.json()).code, 'INVALID_EDIT_PREVIEW');
  const unchanged = await service.previewStructuredEdit({
    token: overflowRes.confirmToken, sessionKey,
    edits: [{ operationId: opId, text: shortAddition }],
    extraShortens: [{ targetId: shortenTarget.targetId, text: shortenTarget.text }],
  });
  assert.equal(unchanged.ok, true);
  assert.deepEqual(unchanged.extraShortens, []);
  const previewRes = await fetch(baseUrl + '/api/chat/preview-confirm', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: unchanged.confirmToken,
      sessionKey,
      edits: [{ operationId: overflowRes.overflowCandidates[0].operationId, text: shortAddition }],
      extraShortens: [{ targetId: shortenTarget.targetId, text: shorterExisting }],
    }),
  });
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json();
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.overflow, false);
  assert.equal(previewBody.pageCount, 1);
  const previewShorten = previewBody.editOutcomes.find(({ kind }) => kind === 'layout_shorten');
  assert.equal(previewShorten.originalText, shortenTarget.text);
  assert.equal(previewShorten.text, shorterExisting);
  assert.equal(previewShorten.status, 'needs_confirm');
  assert.equal(previewShorten.operationId, undefined);

  const applyRes = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: previewBody.confirmToken, sessionKey }),
  });
  assert.equal(applyRes.status, 200);
  const applyBody = await applyRes.json();
  assert.equal(applyBody.ok, true);
  assert.equal(applyBody.result.activeVersion, 2);
  assert.equal(applyBody.result.pageCount, 1);
  assert.equal(state.calls, callsAfterOverflow);
  const pdfText = await extractResumePdfText(await fs.readFile(applyBody.result.pdfPath));
  assert.ok(pdfText.includes(shortAddition), pdfText);
  assert.ok(pdfText.includes(shorterExisting), pdfText);
  const metadata = JSON.parse(await fs.readFile(path.join(path.dirname(applyBody.result.texPath), 'metadata.json')));
  assert.ok(metadata.editOutcomes.some((item) =>
    item.kind === 'layout_shorten' && item.status === 'applied' && item.text === shorterExisting));
});

test('a model paraphrase of a specifically quoted sentence uses the exact wording in the saved PDF', async (t) => {
  const { service, initial, state } = await fixture(t);
  const original = 'I reviewed pantry inventory records.';
  const message = `Add this verbatim to Highlights: "${original}"`;
  const paraphrase = 'Reviewed pantry inventory records.';
  state.answer = (context) => {
    const user = context.sources.find(({ text }) => text === message);
    const step = operation(context, 'append_bullet', paraphrase, user);
    step.facts[0].quote = original;
    return { intent: 'edit', baseRevision: context.revision, operations: [step] };
  };
  const sessionKey = 'fixture-exact-quote';
  let result = await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey,
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-original-001', message });
  if (result.intent === 'confirm') {
    assert.equal(result.editOutcomes[0].text, original);
    result = (await service.confirmStructuredEdit({ token: result.confirmToken, sessionKey })).result;
  }
  assert.equal(result.pageCount, 1);
  assert.ok((await extractResumePdfText(await fs.readFile(result.pdfPath))).includes(original));
});

test('a one-page model retry cannot rewrite explicitly locked wording', async (t) => {
  const { service, initial, state } = await fixture(t, { maxRepairAttempts: 1 });
  const original = `Reviewed ${'also '.repeat(500)}pantry inventory records.`;
  const short = 'Reviewed pantry inventory records.';
  const message = `I reviewed pantry inventory records. Keep this wording verbatim: "${original}"`;
  const before = await fs.readFile(initial.pdfPath);
  state.answer = (context, prompt) => {
    const user = context.sources.find(({ text }) => text === message);
    const retry = prompt.includes('One-page layout retry');
    if (retry) assert.match(prompt, /Keep those words unchanged/);
    const step = operation(context, 'append_bullet', retry ? short : original, user);
    step.facts[0].quote = original;
    return { intent: 'edit', baseRevision: context.revision, operations: [step] };
  };
  const result = await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey: 'fixture-locked-layout',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-locked-001', message });
  assert.equal(result.intent, 'clarify');
  assert.equal(result.overflowEditable, true);
  assert.equal(result.overflowCandidates[0].text, original);
  assert.deepEqual(await fs.readFile(initial.pdfPath), before);
});

test('tightenTextLocally abbreviates connectors and aliases without losing factual equivalence', () => {
  const original = 'Built Kubernetes services utilizing Amazon DynamoDB in order to serve approximately 500 requests.';
  const tightened = tightenTextLocally(original);
  assert.ok(tightened.length < original.length);
  assert.ok(tightened.includes('K8s'));
  assert.ok(tightened.includes('DynamoDB'));
  assert.ok(tightened.includes('500'));
  assert.doesNotMatch(tightened, /\bin order to\b/i);
});


test('stale review never moves a rewritten bullet to a different employer with identical wording', async (t) => {
  const master = INFRASTRUCTURE_MASTER.replace('\\section{Technical Skills}', String.raw`\resumeSubheading{Pine Works}{2023}{Platform Engineer}{Remote}
\begin{itemize}
\item Documented deployment procedures.
\end{itemize}
\section{Technical Skills}`);
  const { service, initial, state } = await fixture(t, { master });
  const sessionKey = 'fixture-rebase-same-bullets';
  const setup = { ...POSTING, sessionKey, folderSlug: initial.folderSlug, editProtocol: 1, baseVersion: 1 };
  const ask = (messageId, text) => {
    const message = 'At Juniper Lab, I ' + text;
    state.answer = (context) => {
      const target = context.targets.find((item) => item.operation === 'rewrite_bullet' &&
        item.label.includes('Juniper Lab') && item.text === 'Documented deployment procedures.');
      const source = context.sources.find((item) => item.text === message);
      return { intent: 'edit', baseRevision: context.revision, operations: [{
        operation: 'rewrite_bullet', targetId: target.id, text, riskLevel: 'needs_review',
        reviewReason: 'Confirm wording.', facts: [{ sourceId: source.id, quote: message, claim: text }],
      }] };
    };
    return service.runChatTurn({ ...setup, message, messageId });
  };
  const pending = await ask('fixture-same-role-old', 'Provisioned Kubernetes clusters.');
  const intervening = await ask('fixture-same-role-new', 'Maintained release dashboards.');
  const saved = await service.confirmStructuredEdit({ sessionKey, token: intervening.confirmToken });
  assert.equal(saved.result.activeVersion, 2);
  await assert.rejects(service.previewStructuredEdit({
    sessionKey, token: pending.confirmToken, repreviewOnLatest: true,
  }), { code: 'RESUME_TARGET_CHANGED' });
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 2);
  const pdf = await extractResumePdfText(await fs.readFile(saved.result.pdfPath));
  assert.match(pdf, /Documented deployment procedures/);
  assert.doesNotMatch(pdf, /Provisioned Kubernetes clusters/);
});

test('first draft preview can re-anchor to the same posting created by another edit', async (t) => {
  const { service, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const sessionKey = 'fixture-first-draft-rebase';
  const posting = { ...POSTING, jobTitle: 'Platform Analyst', editProtocol: 1, sessionKey };
  const ask = (messageId, claim) => {
    const message = 'At Juniper Lab, I ' + claim;
    state.answer = (context) => {
      const target = context.targets.find((item) => item.operation === 'append_bullet' && item.label.includes('Juniper Lab'));
      const source = context.sources.find((item) => item.text === message);
      return { intent: 'edit', baseRevision: context.revision, operations: [{
        operation: 'append_bullet', targetId: target.id, text: claim, riskLevel: 'needs_review',
        reviewReason: 'Confirm wording.', facts: [{ sourceId: source.id, quote: message, claim }],
      }] };
    };
    return service.runChatTurn({ ...posting, message, messageId });
  };
  const waiting = await ask('fixture-prior-draft-a', 'Maintained payroll systems.');
  const duplicate = await ask('fixture-prior-draft-duplicate', 'Designed network dashboards.');
  const first = await ask('fixture-prior-draft-b', 'Designed network dashboards.');
  const v1 = await service.confirmStructuredEdit({ sessionKey, token: first.confirmToken });
  assert.equal(v1.result.activeVersion, 1);
  await assert.rejects(service.previewStructuredEdit({ sessionKey, token: duplicate.confirmToken, repreviewOnLatest: true }),
    { code: 'INVALID_EDIT_PREVIEW', message: /already in this role/ });
  await assert.rejects(service.confirmStructuredEdit({ sessionKey, token: waiting.confirmToken }), { code: 'RESUME_VERSION_CONFLICT' });
  const previousBullet = waiting.shortenTargets.find((target) => target.text.includes('volunteer program'));
  const preview = await service.previewStructuredEdit({
    sessionKey, token: waiting.confirmToken, repreviewOnLatest: true,
    extraShortens: [{ targetId: previousBullet.targetId, text: 'Documented volunteer shifts.' }],
  });
  assert.notEqual(previousBullet.targetId, preview.extraShortens[0].targetId);
  assert.equal(preview.ok, true);
  const v2 = await service.confirmStructuredEdit({ sessionKey, token: preview.confirmToken });
  assert.equal(v2.result.activeVersion, 2);
  const pdf = await extractResumePdfText(await fs.readFile(v2.result.pdfPath));
  assert.match(pdf, /Maintained payroll systems/);
  assert.match(pdf, /Designed network dashboards/);
  assert.match(pdf, /Documented volunteer shifts/);
});

test('a model echo is reworded once for the same role, verified, and saved exactly as reviewed', async (t) => {
  const { service, state, initial } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const note = 'At Juniper Lab, I used excel to track supplies. add this to the resume';
  const polished = 'Tracked supplies using Excel.';
  const request = { ...POSTING, editProtocol: 1, sessionKey: 'prose-repair-session', messageId: 'prose-repair-001',
    folderSlug: initial.folderSlug, baseVersion: 1, message: note };
  state.answer = (context, prompt) => {
    const target = context.targets.find((item) => item.operation === 'append_bullet' && item.label.includes('Juniper Lab'));
    const source = context.sources.find((item) => item.text === note);
    const repairing = prompt.includes('Operations to reword:\n');
    const text = repairing ? polished : note;
    return { intent: 'edit', baseRevision: context.revision, operations: [{
      operation: target.operation, targetId: target.id, text, riskLevel: 'low',
      facts: [{ sourceId: source.id, quote: repairing ? 'I used excel to track supplies.' : note, claim: text }],
    }] };
  };
  const pending = await service.runChatTurn(request);
  assert.equal(pending.intent, 'confirm', JSON.stringify(pending.editOutcomes));
  assert.equal(pending.editOutcomes[0].text, polished);
  assert.match(pending.editOutcomes[0].target, /Juniper Lab/);
  assert.equal(state.calls, 3); // Generate, propose, polish.
  const { result: saved } = await service.confirmStructuredEdit({ token: pending.confirmToken, sessionKey: request.sessionKey });
  const pdf = await extractResumePdfText(await fs.readFile(saved.pdfPath));
  assert.ok(pdf.includes(polished));
  assert.doesNotMatch(pdf, /add this to the resume|I used excel/i);
  assert.equal(saved.pageCount, 1);
  assert.equal(state.calls, 3);
});

test('a second echo or a prose retry aimed at another section cannot publish a raw note', async (t) => {
  const { service, state, initial } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const note = 'At Juniper Lab, I organized the paperwork. Add this to the resume.';
  for (const otherTarget of [false, true]) {
    state.answer = (context, prompt) => {
      const moved = otherTarget && prompt.includes('Operations to reword:\n');
      const target = context.targets.find((item) => item.operation === 'append_bullet' && item.label.includes(moved ? 'Highlights' : 'Juniper Lab'));
      const source = context.sources.find((item) => item.text === note);
      const text = moved ? 'Organized the paperwork.' : note;
      return { intent: 'edit', baseRevision: context.revision, operations: [{
        operation: target.operation, targetId: target.id, text, facts: [{ sourceId: source.id, quote: note, claim: text }],
      }] };
    };
    const calls = state.calls;
    const result = await service.runChatTurn({ ...POSTING, editProtocol: 1, folderSlug: initial.folderSlug, baseVersion: 1,
      sessionKey: 'prose-wrong-role', messageId: 'prose-retry-' + otherTarget, message: note });
    assert.equal(result.intent, 'clarify');
    assert.equal(result.editOutcomes[0].kind, 'polish_needed');
    assert.equal(state.calls - calls, 2);
    assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);
  }
});

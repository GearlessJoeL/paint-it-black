import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer, fetch } from './companion-http-fixture.mjs';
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
  .replace('Spreadsheets', String.raw`\textbf{Languages}: Python\\
\textbf{Infrastructure \& DevOps}: Docker, Linux`);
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
        return {
          data: {
            companyName: POSTING.companyName,
            jobTitle: POSTING.jobTitle,
            slots: [{ id: 'B1', latex: 'Prepared documentation for a volunteer program.' }],
          },
        };
      }
      assert.doesNotMatch(prompt, /rowan@example\.test/);
      return { data: await state.answer(contextFrom(prompt), prompt) };
    },
  });
  const companion = createCompanionServer({ config: { resumeRepoDir, dataDir, maxRepairAttempts: options.maxRepairAttempts ?? 0 }, registry });
  const initial = await companion.service.runTailorJob(POSTING);
  return { ...companion, initial, state };
}

function operation(context, kind, text, source = null) {
  const target = context.targets.find(({ operation: op }) => op === kind);
  assert.ok(target);
  return {
    operation: kind,
    targetId: target.id,
    text,
    derivedMetric: null,
    riskLevel: 'low',
    reviewReason: 'Preview update.',
    facts: source ? [{ sourceId: source.id, quote: source.text, claim: text }] : [],
  };
}

async function applyPreview(service, preview, sessionKey) {
  assert.equal(preview.intent, 'confirm', JSON.stringify(preview));
  assert.ok(preview.confirmToken);
  const confirmed = await service.confirmStructuredEdit({ token: preview.confirmToken, sessionKey });
  assert.equal(confirmed.ok, true);
  return confirmed.result;
}

test('structured edit preparation omits contact info and exposes document targets cleanly', () => {
  const privacy = createResumePrivacy(MASTER);
  const { context } = prepareStructuredEdit({
    tex: MASTER, masterTex: MASTER, revisionId: 'draft-1',
    userTurns: [{ id: 'user:1', kind: 'user', text: FACT }], privacy,
  });
  const text = 'Prepared documentation for a volunteer program.';
  const rewrite = context.targets.find(({ operation: op, label }) => op === 'rewrite_bullet' && label === 'Highlights of Qualifications');
  const append = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label === 'Highlights of Qualifications');
  assert.equal(rewrite.text, text);
  assert.equal(append.text, text);
  assert.equal(context.sources.find(({ id }) => id === 'resume:0:' + rewrite.id).text, text);
  assert.doesNotMatch(JSON.stringify(context), /rowan@example\.test/);
});

test('generalized chat supports free polishing with **bold**, append, delete, reorder, and rewrite_skills via light preview', async (t) => {
  const { service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const sessionKey = 'fixture-generalized-01';
  const base = { ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug, baseVersion: 1 };

  // 1. Free casual/Chinese polishing with **bold** + rewrite_skills (removes Linux, reorders Python/Go) + delete_bullet.
  state.answer = (context) => {
    const workBullets = context.targets.filter(({ operation: op, label }) => op === 'rewrite_bullet' && label.includes('Juniper Lab'));
    const workList = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    const infraSkills = context.targets.find(({ operation: op, text }) => op === 'add_skills' && text.startsWith('Infrastructure & DevOps:'));
    assert.equal(workBullets.length, 3);
    assert.equal(workList.bulletIds.length, 3);
    return {
      intent: 'edit',
      baseRevision: context.revision,
      operations: [
        {
          operation: 'append_bullet',
          targetId: workList.id,
          text: 'Provisioned **Kubernetes** pods and **DynamoDB** tables via **Terraform**, cutting setup time by **60%**.',
          facts: [], derivedMetric: null, riskLevel: 'low', reviewReason: '润色并加粗关键技术与指标。',
        },
        {
          operation: 'delete_bullet',
          targetId: workBullets[2].id,
          text: '',
          facts: [], derivedMetric: null, riskLevel: 'low', reviewReason: '删除第 3 条 build runners 经历。',
        },
        {
          operation: 'rewrite_skills',
          targetId: infraSkills.id,
          text: 'Infrastructure & DevOps: Terraform, Kubernetes, Docker',
          facts: [], derivedMetric: null, riskLevel: 'low', reviewReason: '更新技能顺序并移除 Linux。',
        },
      ],
    };
  };

  const preview1 = await service.runChatTurn({
    ...base, messageId: 'gen-01', message: '帮我把在 Juniper 用 terraform 搭 k8s 和 dynamodb 省了 60% 时间加进去顺便加粗，删掉最后一条，技能里把 Linux 删了加上 Terraform 和 K8s',
  });
  assert.equal(preview1.intent, 'confirm');
  assert.deepEqual(preview1.editOutcomes.map(({ status }) => status), ['needs_confirm', 'needs_confirm', 'needs_confirm']);
  assert.equal(preview1.editOutcomes[1].operation, 'delete_bullet');
  assert.equal(preview1.editOutcomes[1].originalText, 'Maintained Linux build runners.');
  // Draft remains untouched at v1 until user clicks Apply.
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);

  const callsBeforeApply = state.calls;
  const v2 = await applyPreview(service, preview1, sessionKey);
  assert.equal(v2.activeVersion, 2);
  assert.equal(v2.pageCount, 1);
  assert.equal(state.calls, callsBeforeApply);
  const tex2 = await fs.readFile(v2.texPath, 'utf8');
  assert.ok(tex2.includes(String.raw`\textbf{Kubernetes}`));
  assert.ok(tex2.includes(String.raw`\textbf{60\%}`));
  assert.ok(!tex2.includes('Maintained Linux build runners.'));
  assert.ok(tex2.includes(String.raw`\textbf{Infrastructure \& DevOps}: Terraform, Kubernetes, Docker`));
  const pdf2 = await extractResumePdfText(await fs.readFile(v2.pdfPath));
  assert.ok(pdf2.includes('Provisioned Kubernetes pods'));
  assert.ok(!pdf2.includes('Maintained Linux build runners'));

  // 2. Reorder bullets via reorder_bullets.
  state.answer = (context) => {
    const workList = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    assert.equal(workList.bulletIds.length, 3);
    const reordered = [workList.bulletIds[2], workList.bulletIds[0], workList.bulletIds[1]];
    return {
      intent: 'edit',
      baseRevision: context.revision,
      operations: [{
        operation: 'reorder_bullets',
        targetId: workList.id,
        text: reordered.join(', '),
        facts: [], derivedMetric: null, riskLevel: 'low', reviewReason: '把 Terraform 这条移到第一条。',
      }],
    };
  };
  const preview2 = await service.runChatTurn({
    ...base, baseVersion: 2, messageId: 'gen-02', message: '把刚刚加的 Terraform 这条放到 Juniper Lab 第一条',
  });
  const v3 = await applyPreview(service, preview2, sessionKey);
  assert.equal(v3.activeVersion, 3);
  const tex3 = await fs.readFile(v3.texPath, 'utf8');
  assert.ok(tex3.indexOf('Provisioned \\textbf{Kubernetes}') < tex3.indexOf('Documented deployment procedures.'));
});

test('structured chat preserves prior turns, supports saving to experience library without auto-overlay, and enforces version checks', async (t) => {
  const { service, initial, state, config, registry } = await fixture(t);
  const sessionKey = 'fixture-chat-123';
  const base = { ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug, baseVersion: 1 };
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
      ],
    };
  };

  const preview = await service.runChatTurn({
    ...base, messageId: 'fixture-msg-002', message: '把刚才那段单独加到 Highlights，也把 GIS 补到技能里。',
    history: [{ id: 'invented-history-id', role: 'user', text: 'invented cloud claim' }],
  });
  const updated = await applyPreview(service, preview, sessionKey);
  assert.equal(updated.activeVersion, 2);
  assert.equal(updated.pageCount, 1);
  assert.deepEqual(updated.editOutcomes.map(({ status }) => status), ['applied', 'applied']);
  const tex = await fs.readFile(updated.texPath, 'utf8');
  assert.match(tex, /\\item Prepared documentation for a volunteer program\./);
  assert.match(tex, /\\item Used GIS for 2 years\./);
  assert.match(tex, /Spreadsheets, GIS/);
  assert.match(tex, /rowan@example\.test/);

  // Explicit user save to experience library works and stays out of unrelated prompts.
  const library = new ExperienceLibrary({ dataDir: config.dataDir });
  const masterPath = path.join(config.resumeRepoDir, 'resume.tex');
  assert.deepEqual(await library.confirmed(masterPath), []);
  const token = updated.editOutcomes[0].saveExperience;
  assert.ok(token);
  const confirmed = await saveChatExperience(registry, { token, sessionKey });
  assert.deepEqual(confirmed, { ok: true });
  assert.equal((await library.confirmed(masterPath))[0].text, 'Used GIS for 2 years.');

  // Stale baseVersion triggers RESUME_VERSION_CONFLICT before invoking model.
  const modelCalls = state.calls;
  await assert.rejects(service.runChatTurn({
    ...base, messageId: 'fixture-msg-003', message: 'Edit the old v1 draft.',
  }), { code: 'RESUME_VERSION_CONFLICT' });
  assert.equal(state.calls, modelCalls);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 2);
  assert.equal(await fs.readFile(updated.texPath, 'utf8'), tex);
});

test('overflowing chat edit runs layout retry before emitting confirm preview and leaves archive untouched until Apply', async (t) => {
  const master = INFRASTRUCTURE_MASTER.replace('\\begin{document}', '\\setlength{\\textheight}{5.8in}\n\\begin{document}');
  const { service, initial, state } = await fixture(t, { master, maxRepairAttempts: 1 });
  const zhPrompt = '在 Juniper Lab 用 Terraform 搭了 k8s 资源';
  const verbose = `Provisioned ${'also '.repeat(500)}Kubernetes resources using Terraform.`;
  const concise = 'Provisioned Kubernetes resources using Terraform.';
  state.answer = (context, prompt) => {
    const work = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    const text = /One-page layout retry/.test(prompt) ? concise : verbose;
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text, derivedMetric: null,
        riskLevel: 'low', reviewReason: '已整理为英文简历句式。', facts: [],
      }],
    };
  };

  const sessionKey = 'fixture-confirm-fit-01';
  const pending = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey,
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-fit-001', message: zhPrompt,
  });
  assert.equal(pending.intent, 'confirm');
  assert.ok(pending.confirmToken);
  assert.equal(pending.editOutcomes[0].text, concise);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);

  const applied = await applyPreview(service, pending, sessionKey);
  assert.equal(applied.pageCount, 1);
  assert.equal(applied.activeVersion, 2);
  const pdfText = await extractResumePdfText(await fs.readFile(applied.pdfPath));
  assert.match(pdfText, /Provisioned Kubernetes resources using Terraform\./);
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
      const work = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
      return {
        intent: 'edit', baseRevision: context.revision,
        operations: [{
          operation: 'append_bullet', targetId: work.id, text: 'Provisioned Kubernetes clusters using Terraform.',
          derivedMetric: null, riskLevel: 'needs_review', reviewReason: 'Review wording.', facts: [],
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

  // Case 2: Confirm succeeds in workspace A; retrying after switching to workspace B still returns workspace A's pinned URL.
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

  // Case 3: Restore v1 in workspace A; downloading the pinned v2 URL still returns v2.
  config.resumeRepoDir = workspaceA;
  await service.restoreRevision(initialA.folderSlug, 1);
  const v2PdfRes = await fetch(baseUrl + retryBody.result.downloadUrl);
  assert.equal(v2PdfRes.status, 200);
  const v2PdfText = await extractResumePdfText(Buffer.from(await v2PdfRes.arrayBuffer()));
  assert.match(v2PdfText, /Provisioned Kubernetes clusters using Terraform/);
});

test('first confirm from master does not silently overlay saved experiences and carries chat evidence', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-confirm-first-master-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resumeRepoDir = path.join(home, 'resume');
  const dataDir = path.join(home, 'state');
  await fs.mkdir(resumeRepoDir);
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);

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
    const highlights = context.targets.find(({ operation: op, label }) => op === 'rewrite_bullet' && label.includes('Highlights'));
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'rewrite_bullet', targetId: highlights.id, text: enClaim, derivedMetric: null,
        riskLevel: 'low', reviewReason: 'Translated to English.', facts: [],
      }],
    };
  };

  const pending = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, messageId: 'fixture-fm-001', message: zhFact,
  });
  const applied = await applyPreview(service, pending, sessionKey);
  assert.equal(applied.activeVersion, 1);
  assert.equal(applied.pageCount, 1);
  const pdfText = await extractResumePdfText(await fs.readFile(applied.pdfPath));
  assert.ok(pdfText.includes(enClaim), pdfText);
  assert.ok(!pdfText.includes(SAVED));

  let sawPriorFact = false;
  state.answer = (context) => {
    sawPriorFact = context.sources.some(({ id, text }) => id === 'user:fixture-fm-001' && text === zhFact);
    return { intent: 'qa', reply: 'Seen prior statement.' };
  };
  await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: applied.folderSlug,
    baseVersion: 1, messageId: 'fixture-fm-002', message: '把刚才那句再短一点',
  });
  assert.equal(sawPriorFact, true);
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
    const work = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: dupText, derivedMetric: null,
        riskLevel: 'low', reviewReason: '', facts: [],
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
    const cedar = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Cedar Labs'));
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: cedar.id, text: dupText, derivedMetric: null,
        riskLevel: 'low', reviewReason: '', facts: [],
      }],
    };
  };
  const okOtherRole = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey: 'fixture-dup-01',
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-dup-m2', message: otherRoleMsg,
  });
  const saved = await applyPreview(service, okOtherRole, 'fixture-dup-01');
  assert.equal(saved.activeVersion, 2);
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
    const work = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: 'Provisioned Kubernetes resources with Terraform.', derivedMetric: null,
        riskLevel: 'low', reviewReason: 'Translated to English.', facts: [],
      }],
    };
  };
  const pending1 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-ip-01', message: zhMsg,
  });
  assert.equal(pending1.intent, 'confirm');
  const opId = pending1.editOutcomes[0].operationId;
  const callsAfterTurn1 = state.calls;

  // 1. Inline edit + re-preview (0 LLM calls) + Apply.
  const customWording = 'Built **K8s** infrastructure using **Terraform**.';
  const previewRes = await postJson('/api/chat/preview-confirm', {
    token: pending1.confirmToken, sessionKey, edits: [{ operationId: opId, text: customWording }],
  });
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json();
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.editOutcomes[0].text, customWording);
  assert.equal(state.calls, callsAfterTurn1);

  const confirmRes = await postJson('/api/chat/confirm-edit', { token: previewBody.confirmToken, sessionKey });
  assert.equal(confirmRes.status, 200);
  const confirmBody = await confirmRes.json();
  assert.equal(confirmBody.result.activeVersion, 2);
  assert.equal(state.calls, callsAfterTurn1);
  const pdfText = await extractResumePdfText(await fs.readFile(confirmBody.result.pdfPath));
  assert.ok(pdfText.includes('Built K8s infrastructure using Terraform.'), pdfText);

  // 2. Discard invalidates pending token.
  const pending2 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-ip-02', message: '在 Juniper Lab 监控了镜像推送',
  });
  const discardRes = await postJson('/api/chat/discard-confirm', { token: pending2.confirmToken, sessionKey });
  assert.equal(discardRes.status, 200);
  assert.equal((await discardRes.json()).discarded, true);
  assert.equal((await postJson('/api/chat/confirm-edit', { token: pending2.confirmToken, sessionKey })).status, 409);

  // 3. Stale draft conflict -> repreviewOnLatest re-anchors candidate wording on latest draft and applies cleanly.
  const pending3 = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-ip-03', message: '在 Juniper Lab 写了告警脚本',
  });
  state.answer = (context) => {
    const work = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [{
        operation: 'append_bullet', targetId: work.id, text: 'Added CI lint checks.', derivedMetric: null,
        riskLevel: 'low', reviewReason: '', facts: [],
      }],
    };
  };
  const v3Preview = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 2, messageId: 'fixture-ip-04', message: 'At Juniper Lab, I added CI lint checks.',
  });
  const v3 = await applyPreview(service, v3Preview, sessionKey);
  assert.equal(v3.activeVersion, 3);
  const callsBeforeLatest = state.calls;

  const conflictRes = await postJson('/api/chat/confirm-edit', { token: pending3.confirmToken, sessionKey });
  assert.equal(conflictRes.status, 409);
  assert.equal((await conflictRes.json()).code, 'RESUME_VERSION_CONFLICT');

  const repreviewLatest = await postJson('/api/chat/preview-confirm', {
    token: pending3.confirmToken, sessionKey, repreviewOnLatest: true,
  });
  assert.equal(repreviewLatest.status, 200);
  const latestPreviewBody = await repreviewLatest.json();
  const appliedLatest = await postJson('/api/chat/confirm-edit', { token: latestPreviewBody.confirmToken, sessionKey });
  assert.equal(appliedLatest.status, 200);
  const latestBody = await appliedLatest.json();
  assert.equal(latestBody.result.activeVersion, 4);
  assert.equal(state.calls, callsBeforeLatest);
  const latestTex = await fs.readFile(latestBody.result.texPath, 'utf8');
  assert.ok(latestTex.includes('Added CI lint checks.'));
  assert.ok(latestTex.includes('Provisioned Kubernetes resources with Terraform.'));
});

test('a rewrite and reorder of the same list can be confirmed together or in either sequence', async (t) => {
  for (const first of ['both', 'rewrite_bullet', 'reorder_bullets']) {
    const { service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
    const sessionKey = 'fixture-reorder-' + first;
    state.answer = ({ revision, targets }) => {
      const list = targets.find(t => t.bulletIds?.length === 3);
      const [a, b, c] = list.bulletIds;
      return {
        intent: 'edit', baseRevision: revision,
        operations: [
          { operation: 'reorder_bullets', targetId: list.id, text: [b, c, a].join(', ') },
          { operation: 'rewrite_bullet', targetId: a, text: 'Documented **deployment** steps.' },
        ],
      };
    };
    let preview = await service.runChatTurn({
      ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug, baseVersion: 1,
      messageId: 'fixture-reorder-01', message: 'Polish the deployment bullet and move it last.',
    });
    assert.equal(preview.intent, 'confirm');
    assert.match(preview.editOutcomes[0].text, /3\. Documented \*\*deployment\*\* steps\./);
    const calls = state.calls;
    const selected = preview.editOutcomes.find(item => item.operation === first);
    if (first === 'rewrite_bullet') {
      preview = await service.previewStructuredEdit({
        sessionKey, token: preview.confirmToken, selectedOperationIds: [selected.operationId],
      });
      assert.doesNotMatch(preview.editOutcomes[0].text, /target-/);
    }
    let applied = await service.confirmStructuredEdit({
      sessionKey, token: preview.confirmToken,
      ...(first !== 'both' && { selectedOperationIds: [selected.operationId] }),
    });
    if (first !== 'both') {
      const partial = await fs.readFile(applied.result.texPath, 'utf8');
      assert.equal(partial.includes('deployment procedures.'), first === 'reorder_bullets');
      assert.equal(partial.indexOf('Documented') < partial.indexOf('Reviewed'), first === 'rewrite_bullet');
      if (first === 'reorder_bullets') assert.match(applied.result.editOutcomes[0].text, /3\. Documented deployment procedures\./);
      assert.ok(applied.remainingConfirmToken);
      applied = await service.confirmStructuredEdit({ sessionKey, token: applied.remainingConfirmToken });
    }
    const tex = await fs.readFile(applied.result.texPath, 'utf8');
    assert.ok(tex.includes(String.raw`\item Reviewed Linux service logs.
\item Maintained Linux build runners.
\item Documented \textbf{deployment} steps.`));
    assert.deepEqual(applied.result.editOutcomes.map(o => o.status), ['applied', 'applied']);
    if (first === 'reorder_bullets') assert.ok(applied.result.editOutcomes[1].saveExperience);
    const pdf = await extractResumePdfText(await fs.readFile(applied.result.pdfPath));
    assert.match(pdf, /Reviewed Linux service logs\..*Maintained Linux build runners\..*Documented deployment steps\./s);
    assert.equal(state.calls, calls);
  }
});

test('partial multi-item apply saves selected item, preserves remaining items, and applies remainder via follow-up token', async (t) => {
  const { server, service, initial, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const sessionKey = 'fixture-partial-apply-01';
  const msg = '在 Juniper Lab 用 Terraform 搭了集群，并加 Rust 到技能';
  state.answer = (context) => {
    const work = context.targets.find(({ operation: op, label }) => op === 'append_bullet' && label.includes('Juniper Lab'));
    const skills = context.targets.find(({ operation: op }) => op === 'add_skills');
    return {
      intent: 'edit', baseRevision: context.revision,
      operations: [
        {
          operation: 'append_bullet', targetId: work.id, text: 'Provisioned clusters using Terraform.', derivedMetric: null,
          riskLevel: 'low', reviewReason: 'Added work bullet.', facts: [],
        },
        {
          operation: 'add_skills', targetId: skills.id, text: 'Rust', derivedMetric: null,
          riskLevel: 'low', reviewReason: 'Added Rust.', facts: [],
        },
      ],
    };
  };
  const pending = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-pa-01', message: msg,
  });
  assert.equal(pending.intent, 'confirm');
  const [opWork, opSkill] = pending.editOutcomes.map(({ operationId }) => operationId);
  assert.ok(opWork && opSkill);
  const callsBeforeApply = state.calls;

  const firstRes = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: pending.confirmToken, sessionKey, selectedOperationIds: [opWork] }),
  });
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json();
  assert.equal(firstBody.result.activeVersion, 2);
  assert.deepEqual(firstBody.result.editOutcomes.map(({ status }) => status), ['applied', 'needs_confirm']);
  assert.ok(firstBody.remainingConfirmToken);

  const secondRes = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: firstBody.remainingConfirmToken, sessionKey }),
  });
  assert.equal(secondRes.status, 200);
  const secondBody = await secondRes.json();
  assert.equal(secondBody.result.activeVersion, 3);
  assert.deepEqual(secondBody.result.editOutcomes.map(({ status }) => status), ['applied', 'applied']);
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
  state.answer = (context) => ({
    intent: 'edit', baseRevision: context.revision,
    operations: [operation(context, 'append_bullet', wording)],
  });
  const overflowRes = await service.runChatTurn({
    ...POSTING, editProtocol: 1, sessionKey, folderSlug: initial.folderSlug,
    baseVersion: 1, messageId: 'fixture-oe-01', message: 'I ' + wording,
  });
  assert.equal(overflowRes.intent, 'clarify');
  assert.equal(overflowRes.overflowEditable, true);
  assert.ok(overflowRes.confirmToken);
  const callsAfterOverflow = state.calls;

  const directApply = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: overflowRes.confirmToken, sessionKey }),
  });
  assert.equal(directApply.status, 409);

  const shortenTarget = overflowRes.shortenTargets[0];
  const shortAddition = 'Prepared inventory records for volunteer shifts.';
  const shorterExisting = 'Prepared documentation for volunteers.';
  const previewRes = await fetch(baseUrl + '/api/chat/preview-confirm', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: overflowRes.confirmToken,
      sessionKey,
      edits: [{ operationId: overflowRes.overflowCandidates[0].operationId, text: shortAddition }],
      extraShortens: [{ targetId: shortenTarget.targetId, text: shorterExisting }],
    }),
  });
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json();
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.pageCount, 1);

  const applyRes = await fetch(baseUrl + '/api/chat/confirm-edit', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: previewBody.confirmToken, sessionKey }),
  });
  assert.equal(applyRes.status, 200);
  const applyBody = await applyRes.json();
  assert.equal(applyBody.result.activeVersion, 2);
  assert.equal(applyBody.result.pageCount, 1);
  assert.equal(state.calls, callsAfterOverflow);
  const pdfText = await extractResumePdfText(await fs.readFile(applyBody.result.pdfPath));
  assert.ok(pdfText.includes(shortAddition), pdfText);
  assert.ok(pdfText.includes(shorterExisting), pdfText);
});

test('explicit verbatim wording is preserved verbatim on preview and locked during layout retries', async (t) => {
  const { service, initial, state } = await fixture(t, { maxRepairAttempts: 1 });
  const original = 'I reviewed pantry inventory records.';
  const message = `Add this verbatim to Highlights: "${original}"`;
  state.answer = (context) => ({
    intent: 'edit', baseRevision: context.revision,
    operations: [operation(context, 'append_bullet', 'Reviewed pantry inventory records.')],
  });
  const sessionKey = 'fixture-exact-quote';
  const preview = await service.runChatTurn({ ...POSTING, editProtocol: 1, sessionKey,
    folderSlug: initial.folderSlug, baseVersion: 1, messageId: 'fixture-original-001', message });
  assert.equal(preview.intent, 'confirm');
  assert.equal(preview.editOutcomes[0].text, original);
  const saved = await applyPreview(service, preview, sessionKey);
  assert.ok((await extractResumePdfText(await fs.readFile(saved.pdfPath))).includes(original));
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
    state.answer = (context) => {
      const target = context.targets.find((item) => item.operation === 'rewrite_bullet' &&
        item.label.includes('Juniper Lab') && item.text === 'Documented deployment procedures.');
      return { intent: 'edit', baseRevision: context.revision, operations: [{
        operation: 'rewrite_bullet', targetId: target.id, text, riskLevel: 'needs_review',
        reviewReason: 'Confirm wording.', facts: [],
      }] };
    };
    return service.runChatTurn({ ...setup, message: 'At Juniper Lab, I ' + text, messageId });
  };
  const pending = await ask('fixture-same-role-old', 'Provisioned Kubernetes clusters.');
  const intervening = await ask('fixture-same-role-new', 'Maintained release dashboards.');
  const saved = await applyPreview(service, intervening, sessionKey);
  assert.equal(saved.activeVersion, 2);
  await assert.rejects(service.previewStructuredEdit({
    sessionKey, token: pending.confirmToken, repreviewOnLatest: true,
  }), { code: 'RESUME_TARGET_CHANGED' });
});

test('first draft preview can re-anchor to the same posting created by another edit', async (t) => {
  const { service, state } = await fixture(t, { master: INFRASTRUCTURE_MASTER });
  const sessionKey = 'fixture-first-draft-rebase';
  const posting = { ...POSTING, jobTitle: 'Platform Analyst', editProtocol: 1, sessionKey };
  const ask = (messageId, claim) => {
    state.answer = (context) => {
      const target = context.targets.find((item) => item.operation === 'append_bullet' && item.label.includes('Juniper Lab'));
      return { intent: 'edit', baseRevision: context.revision, operations: [{
        operation: 'append_bullet', targetId: target.id, text: claim, riskLevel: 'needs_review',
        reviewReason: 'Confirm wording.', facts: [],
      }] };
    };
    return service.runChatTurn({ ...posting, message: 'At Juniper Lab, I ' + claim, messageId });
  };
  const waiting = await ask('fixture-prior-draft-a', 'Maintained payroll systems.');
  const duplicate = await ask('fixture-prior-draft-duplicate', 'Designed network dashboards.');
  const first = await ask('fixture-prior-draft-b', 'Designed network dashboards.');
  const v1 = await applyPreview(service, first, sessionKey);
  assert.equal(v1.activeVersion, 1);
  await assert.rejects(service.previewStructuredEdit({ sessionKey, token: duplicate.confirmToken, repreviewOnLatest: true }),
    { code: 'INVALID_EDIT_PREVIEW', message: /already in this role/ });
  await assert.rejects(service.confirmStructuredEdit({ sessionKey, token: waiting.confirmToken }), { code: 'RESUME_VERSION_CONFLICT' });
  const previousBullet = waiting.shortenTargets.find((target) => target.text.includes('volunteer program'));
  const preview = await service.previewStructuredEdit({
    sessionKey, token: waiting.confirmToken, repreviewOnLatest: true,
    extraShortens: [{ targetId: previousBullet.targetId, text: 'Documented volunteer shifts.' }],
  });
  assert.equal(preview.ok, true);
  const v2 = await service.confirmStructuredEdit({ sessionKey, token: preview.confirmToken });
  assert.equal(v2.result.activeVersion, 2);
  const pdf = await extractResumePdfText(await fs.readFile(v2.result.pdfPath));
  assert.match(pdf, /Maintained payroll systems/);
  assert.match(pdf, /Designed network dashboards/);
  assert.match(pdf, /Documented volunteer shifts/);
});

test('tightenTextLocally abbreviates connectors and aliases cleanly', () => {
  const original = 'Built Kubernetes services utilizing Amazon DynamoDB in order to serve approximately 500 requests.';
  const tightened = tightenTextLocally(original);
  assert.ok(tightened.length < original.length);
  assert.ok(tightened.includes('K8s'));
  assert.ok(tightened.includes('DynamoDB'));
  assert.ok(tightened.includes('500'));
  assert.doesNotMatch(tightened, /\bin order to\b/i);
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
  assert.deepEqual(await fs.readFile(initial.pdfPath), oldPdf);
  assert.equal((await service.listRevisions(initial.folderSlug)).length, 1);
});

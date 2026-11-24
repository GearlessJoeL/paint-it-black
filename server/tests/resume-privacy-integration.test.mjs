import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { CodexCliAdapter } from '../agents/codex.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { createCompanionServer } from '../index.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';

const NAME = 'Taylor Example';
const EMAIL = 'taylor@example.test';
const PHONE = '613-555-0195';
const ADDRESS = '186 Sample Quay';
const PROFILE = 'https://example.test/profile/taylor-candidate';
const REFERENCES = 'reference@example.test';
const HIDDEN = 'PRIVATE-FIXTURE-COMMENT';
const FIRST_BULLET = 'Scheduled volunteers for morning and evening shifts.';
const SECOND_BULLET = 'Prepared inventory records after each shift.';
const THIRD_BULLET = 'Shared daily handoff notes with the front desk.';
const MASTER = String.raw`\documentclass[11pt,letterpaper]{article}
\newcommand{\resumeSubheading}[4]{\textbf{#1}\quad #2\par #3\quad #4\par}
\newcommand{\resumeItem}[1]{\noindent #1\par}
\begin{document}
\begin{center}
\textbf{${NAME}}\par
${EMAIL}\quad ${PHONE}\par
${ADDRESS}\par
${PROFILE}\par
\end{center}
\section{Experience}
\resumeSubheading{Fictional Pantry}{2023--2025}{Shift Lead}{Maple Bay, Ontario}
\resumeItem{${FIRST_BULLET}}
\resumeItem{${SECOND_BULLET}}
\resumeItem{${THIRD_BULLET}}
% \resumeItem{${HIDDEN}-BULLET}
\section{Education}
North Coast Training College, Service Operations Certificate\par
% ${HIDDEN}-EDUCATION
\section{Certifications}
First Aid Certification\par
\section{References}
${REFERENCES}\par
\end{document}
`;
const POSTING = {
  companyName: 'Neighborhood Food Network',
  companyManual: true,
  jobTitle: 'Volunteer Coordinator',
  jobTitleManual: true,
  jobDescription: 'The Neighborhood Food Network seeks a Volunteer Coordinator to schedule shifts, maintain inventory records, and use NetSuite.',
};

function assertPrivateInputsOmitted(value) {
  for (const sentinel of [NAME, EMAIL, PHONE, ADDRESS, PROFILE, REFERENCES, HIDDEN]) {
    assert.ok(!value.includes(sentinel), `Unexpected private fixture text in agent input: ${sentinel}`);
  }
}

async function makeFixture(t, adapter) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-privacy-integration-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resumeRepoDir = path.join(root, 'resume');
  await fs.mkdir(resumeRepoDir);
  const masterPath = path.join(resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);
  const registry = new AgentRegistry();
  registry.register(adapter);
  t.after(() => registry.disposeAll());
  const { service } = createCompanionServer({
    config: {
      dataDir: path.join(root, 'data'), resumeRepoDir,
      revisionsDir: path.join(root, 'revisions'), maxRepairAttempts: 1,
    },
    registry,
  });
  return { service, masterPath, resumeRepoDir };
}

async function fakeApi(t, replies) {
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = replies[requests.length];
    requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(reply ? 200 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply
      ? { choices: [{ message: { content: JSON.stringify(reply) } }] }
      : { error: 'Unexpected extra model request.' }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  return { requests, baseUrl: `http://127.0.0.1:${upstream.address().port}/v1` };
}

async function assertProtectedPdf(pdfPath, email = EMAIL) {
  const text = (await extractResumePdfText(await fs.readFile(pdfPath))).replace(/\s+/g, ' ');
  for (const expected of [NAME, email, PHONE, ADDRESS, 'Fictional Pantry', 'Shift Lead', 'North Coast Training College', 'First Aid Certification']) {
    assert.ok(text.includes(expected), `Missing protected PDF content: ${expected}`);
  }
  assert.doesNotMatch(text, /\[EMAIL\]|NetSuite/);
  return text;
}

test('Direct API requests protect personal data through generation, feedback, and repair', async (t) => {
  const revisedBullet = 'Coordinated morning and evening volunteer schedules.';
  const repairedBullet = 'Coordinated volunteer coverage across morning and evening shifts.';
  const overflowingBullet = (`${FIRST_BULLET} `).repeat(85).trim();
  const api = await fakeApi(t, [
    {
      intent: 'generate',
      slots: [
        { id: 'B1', latex: revisedBullet },
        { id: 'B2', latex: 'Prepared inventory records for [EMAIL].' },
        { id: 'B3', latex: 'Used NetSuite for daily handoff notes.' },
        { id: 'CONTACT', latex: 'Replaced the contact header.' },
      ],
      missingKeywords: ['NetSuite'],
      changeSummary: ['Added NetSuite and changed contact details.'],
    },
    { intent: 'edit', slots: [{ id: 'B1', latex: overflowingBullet }] },
    { intent: 'edit', slots: [{ id: 'B1', latex: repairedBullet }] },
    { intent: 'edit', tailoredLatex: 'Invalid LaTeX returned by the model.' },
    { intent: 'edit', slots: [{ id: 'B3', latex: 'Used NetSuite to document 14 volunteer handoffs.' }] },
  ]);
  const { service, masterPath } = await makeFixture(t, new DirectApiAdapter({ env: {} }));
  const input = {
    ...POSTING, agentId: 'api', apiProvider: 'openrouter',
    apiBaseUrl: api.baseUrl, apiKey: 'synthetic-api-key', sessionKey: 'privacy-integration-session',
  };

  const first = await service.runTailorJob(input);
  assert.equal(first.pageCount, 1);
  assert.match(first.changeSummary.join(' '), /Updated a bullet.*Experience/s);
  assert.doesNotMatch(first.changeSummary.join(' '), /NetSuite|changed contact/);
  const draftTex = await fs.readFile(first.texPath, 'utf8');
  assert.equal(draftTex.trim(), MASTER.replace(FIRST_BULLET, revisedBullet).trim());
  const pdfText = await assertProtectedPdf(first.pdfPath);
  assert.ok(pdfText.includes(revisedBullet));

  const second = await service.runRegenerateJob({
    ...input, folderSlug: first.folderSlug, feedback: 'Refine the description of the volunteer schedules.',
  });
  assert.equal(second.repairAttempts, 1);
  assert.equal(second.pageCount, 1);
  const beforeFailurePaths = [second.texPath, second.pdfPath, second.standardPdfPath];
  const beforeFailure = await Promise.all(beforeFailurePaths.map((file) => fs.readFile(file)));
  assert.equal(beforeFailure[0].toString('utf8').trim(), MASTER.replace(FIRST_BULLET, repairedBullet).trim());
  assert.ok((await assertProtectedPdf(second.pdfPath)).includes(repairedBullet));

  await assert.rejects(service.runRegenerateJob({
    ...input, folderSlug: first.folderSlug, feedback: 'Make the first bullet clearer.',
  }));
  assert.deepEqual(await Promise.all(beforeFailurePaths.map((file) => fs.readFile(file))), beforeFailure);
  assert.equal((await service.listRevisions(first.folderSlug)).length, 2);
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);

  assert.equal(api.requests.length, 4);
  for (const { path: requestPath, body } of api.requests) {
    assert.equal(requestPath, '/v1/chat/completions');
    assertPrivateInputsOmitted(JSON.stringify(body.messages));
  }
  assert.match(JSON.stringify(api.requests[0].body.messages), /Volunteer Coordinator/);
  assert.match(JSON.stringify(api.requests[2].body.messages), /page count is [2-9]|must be (?:strictly )?1 page/i);

  const confirmed = await service.runRegenerateJob({
    ...input, folderSlug: first.folderSlug,
    feedback: 'In bullet 3, I used NetSuite to document 14 volunteer handoffs.',
  });
  const confirmedTex = await fs.readFile(confirmed.texPath, 'utf8');
  assert.match(confirmedTex, /Used NetSuite to document 14 volunteer handoffs\./);
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
});

test('structured CLI receives a minimized chat prompt and explicit contact corrections stay local', async (t) => {
  const cliDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-privacy-cli-'));
  t.after(() => fs.rm(cliDir, { recursive: true, force: true }));
  const binaryPath = path.join(cliDir, 'codex');
  const capturePath = path.join(cliDir, 'captures.jsonl');
  const editedBullet = 'Prepared inventory records at the end of each shift.';
  await fs.writeFile(binaryPath, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'mcp') {
  process.stdout.write('[]');
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
    prompt, args, cwd: process.cwd(), hasMaster: fs.existsSync(path.join(process.cwd(), 'resume.tex')),
  }) + '\\n');
  fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
    intent: 'edit', reply: 'Rephrased the inventory bullet.',
    slots: [{ id: 'B2', latex: ${JSON.stringify(editedBullet)} }],
  }));
}
`, { mode: 0o755 });
  const { service, masterPath, resumeRepoDir } = await makeFixture(t, new CodexCliAdapter({ binaryPath, env: process.env }));
  const input = { ...POSTING, agentId: 'codex', sessionKey: 'privacy-cli-session' };
  const first = await service.runChatTurn({
    ...input, message: 'Clarify the description of the inventory work.',
    history: [{ role: 'user', text: `My contact details are ${NAME}, ${EMAIL}, and ${PHONE}.` }],
  });
  assert.equal(first.pageCount, 1);
  const expected = MASTER.replace(SECOND_BULLET, editedBullet);
  assert.equal((await fs.readFile(first.texPath, 'utf8')).trim(), expected.trim());
  assert.ok((await assertProtectedPdf(first.pdfPath)).includes(editedBullet));

  const captured = await fs.readFile(capturePath, 'utf8');
  const calls = captured.trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /inventory work/);
  assertPrivateInputsOmitted(JSON.stringify(calls[0]));
  assert.equal(calls[0].hasMaster, false);
  const relativeCwd = path.relative(await fs.realpath(resumeRepoDir), calls[0].cwd);
  assert.ok(relativeCwd.startsWith(`..${path.sep}`), `Agent cwd overlaps resume storage: ${calls[0].cwd}`);

  const correctedEmail = 'new@example.test';
  const updated = await service.runChatTurn({
    ...input, folderSlug: first.folderSlug, message: `Change my email to ${correctedEmail}`,
  });
  assert.equal(await fs.readFile(capturePath, 'utf8'), captured, 'Contact corrections should not invoke the model.');
  assert.equal((await fs.readFile(updated.texPath, 'utf8')).trim(), expected.replace(EMAIL, correctedEmail).trim());
  assert.ok(!(await assertProtectedPdf(updated.pdfPath, correctedEmail)).includes(EMAIL));
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
});

test('warmup and reconnect keep private CLI processing on demand', async (t) => {
  const { service } = await makeFixture(t, {
    id: 'antigravity',
    label: 'Fixture CLI',
    async checkStatus() { return { id: 'antigravity', installed: true }; },
    async prewarm() { assert.fail('Private resume operations must not launch a persistent warm worker.'); },
  });
  assert.deepEqual(await service.warmup(), { ok: false });
  assert.ok((await service.reconnect()).agents.some(({ id }) => id === 'antigravity'));
});

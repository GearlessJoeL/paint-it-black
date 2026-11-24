import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExperienceLibrary, experienceTargets } from '../experience-library.mjs';
import { createCompanionServer } from '../index.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { describeStructuredEditDocument } from '../structured-edit-document.mjs';
import { issueExperienceToken, loadEditExperiences, saveChatExperience } from '../structured-edit-experiences.mjs';
import { offerSavedExperiences, prepareStructuredEdit, resolveStructuredEdit } from '../structured-edit-plan.mjs';

const EARLY_ROLE = String.raw`\resumeSubheading{City Archives}{2021--2022}{Assistant}{Example City}
\resumeItemListStart
  \resumeItem{Cataloged paper records.}
  % \resumeItem{Prepared unsaved Acrobat invoices for archival transfers.}
\resumeItemListEnd`;
const MASTER = String.raw`\begin{document}
\textbf{Alex Example} alex@example.test
\section{Highlights}
\begin{itemize}
  \item Assisted with public records inquiries.
\end{itemize}
\section{Experience}
${EARLY_ROLE}
\resumeSubheading{City Archives}{2023--2024}{Assistant}{Example City}
\resumeItemListStart
  \resumeItem{Updated public finding aids.}
\resumeItemListEnd
\end{document}`;
const SESSION = 'experience-session-01';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paint-structured-experiences-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { dataDir: path.join(root, 'data'), resumeRepoDir: path.join(root, 'resume'), port: 0 };
  await fs.mkdir(config.resumeRepoDir);
  const masterPath = path.join(config.resumeRepoDir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);
  const library = new ExperienceLibrary(config);
  const targetKey = experienceTargets(MASTER).find(({ label }) => label.includes('2021--2022')).key;
  return { config, masterPath, masterTex: MASTER, library, targetKey, sessionKey: SESSION };
}

test('loads relevant confirmed facts with the exact role scope and masks personal text', async (t) => {
  const { config, masterPath, masterTex, library, targetKey } = await fixture(t);
  const current = await library.review(masterPath, masterTex);
  const fact = 'Used Acrobat to index records associated with alex@example.test.';
  const updated = await library.mutate(masterPath, masterTex, {
    action: 'save', master: current.master, revision: current.revision, targetKey, text: fact,
  });
  assert.ok(current.candidates.some(({ text }) => text.includes('unsaved Acrobat')));
  const descriptor = describeStructuredEditDocument(masterTex);
  const privacy = createResumePrivacy(masterTex);
  const matching = await loadEditExperiences({ config, masterPath, masterTex, descriptor, query: 'Acrobat', privacy });
  const early = descriptor.targets.find(({ role, operation }) => role?.dates === '2021--2022' && operation === 'append_bullet');
  const next = descriptor.targets.find(({ role, operation }) => role?.dates === '2023--2024' && operation === 'append_bullet');
  assert.equal(matching.sources.length, 1);
  assert.equal(matching.sources[0].id, 'experience:' + updated.entries[0].id);
  assert.equal(matching.sources[0].roleId, early.roleId);
  assert.notEqual(matching.sources[0].roleId, next.roleId);
  assert.match(matching.sources[0].text, /PBPRIVATE\d+END/);
  assert.doesNotMatch(JSON.stringify(matching.sources), /alex@example\.test|unsaved/i);
  assert.ok(matching.targets.some(({ targetId, targetKey: key }) => targetId === early.id && key === targetKey));
  assert.ok(matching.targets.some(({ section, roleId }) => section === 'Highlights' && roleId === null));
  const unrelated = await loadEditExperiences({ config, masterPath, masterTex, descriptor, query: 'TypeScript', privacy });
  assert.deepEqual(unrelated.sources, []);

  const ambiguous = describeStructuredEditDocument(masterTex.replace(EARLY_ROLE, EARLY_ROLE + '\n' + EARLY_ROLE));
  const result = await loadEditExperiences({ config, masterPath, masterTex, descriptor: ambiguous, query: 'Acrobat', privacy });
  assert.deepEqual(result.sources, []);
  assert.ok(result.targets.every(({ targetKey: key }) => key !== targetKey));
});

test('confirmed experience HTTP tokens are session-bound and idempotent even when saved concurrently', async (t) => {
  const fixtureData = await fixture(t);
  const { config, library, masterPath, masterTex, targetKey } = fixtureData;
  const registry = {};
  const { server } = createCompanionServer({ config, registry });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const confirm = (body) => fetch(base + '/api/chat/experience', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const offer = { ...fixtureData, revision: 'test-draft-revision', text: 'Used Acrobat to index public records.' };
  const token = issueExperienceToken(registry, offer);
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(issueExperienceToken(registry, offer), token);
  assert.equal((await confirm({ token, sessionKey: 'wrong-session-01' })).status, 409);
  assert.equal((await confirm({ token, sessionKey: SESSION, masterPath })).status, 409);
  assert.deepEqual(await library.confirmed(masterPath), []);

  const results = await Promise.all([confirm({ token, sessionKey: SESSION }), confirm({ token, sessionKey: SESSION })]);
  for (const response of results) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  }
  assert.equal((await confirm({ token, sessionKey: SESSION })).status, 200);
  const review = await (await fetch(base + '/api/experiences')).json();
  assert.equal(review.entries.length, 1);
  assert.deepEqual(review.entries[0], { id: (await library.confirmed(masterPath))[0].id, text: offer.text, source: 'chat', targetKey });
  assert.equal((await library.review(masterPath, masterTex)).revision, review.revision);
});

test('offers expire and cannot attach a fact after any master snapshot change', async (t) => {
  const fixtureData = await fixture(t);
  const { library, masterPath, masterTex } = fixtureData;
  const registry = {};
  const offer = { ...fixtureData, text: 'Indexed records in Acrobat.' };
  const token = issueExperienceToken(registry, offer);
  await fs.writeFile(masterPath, masterTex + '\n% Local edit');
  await assert.rejects(() => saveChatExperience(registry, { token, sessionKey: SESSION }), { statusCode: 409 });
  assert.deepEqual(await library.confirmed(masterPath), []);

  await fs.writeFile(masterPath, masterTex);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const expiring = issueExperienceToken(registry, { ...offer, revision: 'later' });
  clock += 16 * 60_000;
  await assert.rejects(() => saveChatExperience(registry, { token: expiring, sessionKey: SESSION }), { statusCode: 409 });
  assert.deepEqual(await library.confirmed(masterPath), []);
});

test('multi-bullet overviews save and reuse facts under a durable section target', async (t) => {
  const fixtureData = await fixture(t);
  const { config, masterPath, library } = fixtureData;
  const first = String.raw`Assisted with \textbf{MCP servers}, supported public records inquiries.`;
  const second = String.raw`Developed \textbf{catalog APIs}, organized service data.`;
  const original = 'Assisted with public records inquiries.';
  const masterTex = MASTER.replace(original, first + '\n  \\item ' + second);
  await fs.writeFile(masterPath, masterTex);
  const oldBullet = experienceTargets(masterTex).find(({ label, slotId }) => slotId && label.includes('MCP servers,'));
  const overview = experienceTargets(masterTex).find(({ kind }) => kind === 'overview');
  assert.equal(overview.label, 'Highlights');
  assert.notEqual(overview.key, oldBullet.key);
  const beginning = await library.review(masterPath, masterTex);
  const legacyFact = 'Implemented accessible catalog search.';
  await library.mutate(masterPath, masterTex, {
    action: 'save', master: beginning.master, revision: beginning.revision, targetKey: oldBullet.key, text: legacyFact,
  });

  const draft = masterTex.replace(first, 'Coordinated records requests.').replace(second, 'Developed internal search tools.');
  const descriptor = describeStructuredEditDocument(draft);
  const privacy = createResumePrivacy(masterTex, draft);
  const bridge = { config, masterPath, masterTex, descriptor, privacy, query: 'catalog search programs' };
  let loaded = await loadEditExperiences(bridge);
  assert.deepEqual(loaded.sources.map(({ text }) => text), [legacyFact]);
  const append = descriptor.targets.find(({ operation, section }) => operation === 'append_bullet' && section === 'Highlights');
  assert.equal(loaded.targets.find(({ targetId }) => targetId === append.id).targetKey, overview.key);
  assert.ok(loaded.targets.filter(({ section }) => section === 'Highlights').every(({ targetKey }) => targetKey === overview.key));

  const registry = {};
  const save = (text) => saveChatExperience(registry, { sessionKey: SESSION, token: issueExperienceToken(registry, {
    ...fixtureData, masterTex, targetKey: overview.key, text, revision: 'overview-rev',
  }) });
  await save(legacyFact); // A previously saved old bullet target is the same reusable scope.
  assert.equal((await library.confirmed(masterPath)).length, 1);
  const newFact = 'Created public records programs.';
  await save(newFact);
  await save(newFact);
  assert.deepEqual((await library.confirmed(masterPath)).map(({ targetKey }) => targetKey), [oldBullet.key, overview.key]);
  loaded = await loadEditExperiences(bridge);
  assert.deepEqual(loaded.sources.map(({ text }) => text), [legacyFact, newFact]);

  const duplicate = draft.replace('\\section{Experience}', '\\section{Highlights}\nA separate overview.\n\\section{Experience}');
  const ambiguous = await loadEditExperiences({ ...bridge, descriptor: describeStructuredEditDocument(duplicate) });
  assert.ok(ambiguous.targets.every(({ targetKey }) => targetKey !== overview.key));
  assert.deepEqual(ambiguous.sources, []);
});

test('a mixed edit offers only the grounded user claim, retaining its evidence scope', async (t) => {
  const fixtureData = await fixture(t);
  const { config, masterPath, library } = fixtureData;
  const masterTex = MASTER.replace('Assisted with public records inquiries.', 'Reduced review time from 12 to 8 minutes.');
  await fs.writeFile(masterPath, masterTex);
  const privacy = createResumePrivacy(masterTex);
  const revisionId = 'mixed-offer';
  const assertion = 'I used Acrobat to index public records.';
  const prepared = await prepareStructuredEdit({ config, masterPath, masterTex, tex: masterTex, privacy, revisionId,
    userTurns: [{ id: 'user:explicit-turn', kind: 'user', text: assertion }], query: 'mix with Acrobat' });
  const target = prepared.document.targets.find(({ section, operation }) => section === 'Highlights' && operation === 'rewrite_bullet');
  const builtIn = prepared.sources.find(({ id }) => id === 'resume:0:' + target.id);
  const candidateClaim = 'Used Acrobat to index public records.';
  const oldClaim = 'Reduced review time by approximately 33%.';
  const step = {
    targetId: target.id, operation: target.operation, text: oldClaim + ' ' + candidateClaim,
    facts: [
      { sourceId: builtIn.id, quote: builtIn.text, claim: oldClaim },
      { sourceId: 'user:explicit-turn', quote: assertion, claim: candidateClaim },
    ],
    derivedMetric: { operation: 'percent_decrease', sourceId: builtIn.id, quote: 'from 12 to 8 minutes', from: 12, to: 8, unit: 'minutes' },
  };
  const plan = resolveStructuredEdit({ tex: masterTex, revisionId, prepared, privacy,
    payload: { baseRevision: prepared.document.revision, operations: [step] } });
  assert.deepEqual(plan.outcomes.map(({ status }) => status), ['applied']);
  const registry = {};
  const offers = offerSavedExperiences({ ...fixtureData, masterTex, registry, prepared, plan, revision: revisionId });
  assert.ok(offers[0].saveExperience);
  assert.equal(offers[0].saveExperienceText, candidateClaim);
  await saveChatExperience(registry, { token: offers[0].saveExperience, sessionKey: SESSION });
  const entries = await library.confirmed(masterPath);
  assert.deepEqual(entries.map(({ text, source }) => [text, source]), [[candidateClaim, 'chat']]);
  assert.equal(entries[0].targetKey, experienceTargets(masterTex).find(({ kind }) => kind === 'overview').key);
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExperienceLibrary, experienceTargets } from '../experience-library.mjs';
import { createCompanionServer, fetch } from './companion-http-fixture.mjs';

const MASTER = String.raw`\documentclass{article}
\begin{document}
\section{Work Experience}
\resumeSubheading{Example Cafe}{2024}{Shift Lead}{Maple Bay}
\resumeItem{Recorded \textbf{inventory} counts.}
\resumeItem{Prepared team handoff notes.}
% \resumeItem{Verified rush-hour orders before each
% shift handoff.}
% Notes about the previous format are not accomplishments.
\begin{comment}
% \resumeItem{Hidden opaque material.}
\end{comment}
\iffalse
% \resumeItem{Hidden false conditional material.}
\fi
% \resumeSubheading{Archived Store}{2020}{Clerk}{Maple Bay}
% \resumeItem{Processed archived returns.}
\section{Projects}
\begin{itemize}
\item Built a \href{https://example.test/unlisted}{\textbf{demo}}.
% \item Added keyboard navigation.
\end{itemize}
\section{References}
% \resumeItem{Private contact example.}
\section{Education}
% \item This is not an eligible accomplishment.
\end{document}`;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-experience-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const masterPath = path.join(root, 'resume', 'resume.tex');
  return { dataDir, masterPath, library: new ExperienceLibrary({ dataDir }) };
}

function mutation(review, action, fields) {
  return { revision: review.revision, master: review.master, action, ...fields };
}

test('discovers only active and explicitly line-commented accomplishments with scoped targets', async (t) => {
  const { library, masterPath, dataDir } = await fixture(t);
  const review = await library.review(masterPath, MASTER);
  assert.equal(review.master, 'resume.tex');
  assert.deepEqual(review.entries, []);
  assert.deepEqual(review.targets, experienceTargets(MASTER));
  const [role, project] = review.targets;
  assert.deepEqual(review.targets.map(({ label, slotId }) => [label, slotId]), [
    ['Work Experience · Example Cafe · 2024 · Shift Lead', 'B1'],
    ['Projects · Built a demo.', 'B3'],
  ]);
  assert.deepEqual(review.candidates.map(({ text, targetKey, source }) => [text, targetKey, source]), [
    ['Recorded inventory counts.', role.key, 'active-resume'],
    ['Prepared team handoff notes.', role.key, 'active-resume'],
    ['Built a demo.', project.key, 'active-resume'],
    ['Verified rush-hour orders before each shift handoff.', role.key, 'commented-resume'],
    ['Processed archived returns.', '', 'commented-resume'],
    ['Added keyboard navigation.', project.key, 'commented-resume'],
  ]);
  await assert.rejects(fs.access(dataDir), { code: 'ENOENT' });
});

test('target keys survive unrelated insertion but drop colliding role and bullet anchors', () => {
  const targets = experienceTargets(MASTER);
  const rewritten = MASTER.replace('Recorded ', 'Verified ').replace('\\section{Projects}', String.raw`\section{Volunteer Work}
\resumeItem{Sorted donated books.}
\section{Projects}`);
  const later = experienceTargets(rewritten);
  assert.equal(later.find(({ label }) => label === targets[0].label).key, targets[0].key);
  assert.equal(later.find(({ label }) => label === targets[1].label).slotId, 'B4');
  assert.equal(later.find(({ label }) => label === targets[1].label).key, targets[1].key);
  const collisions = MASTER.replace('\\section{Projects}', String.raw`\resumeSubheading{Example Cafe}{2024}{Shift Lead}{Other City}
\resumeItem{Managed stock alerts.}
\section{Projects}`).replace('% \\item Added keyboard navigation.', String.raw`\item Built a demo.`);
  assert.deepEqual(experienceTargets(collisions), []);
});

test('saves only confirmed records, keeps their provenance on edit, and scopes snapshots by path', async (t) => {
  const { dataDir, masterPath, library } = await fixture(t);
  const before = await library.review(masterPath, MASTER);
  const candidate = before.candidates.find(({ text }) => text.startsWith('Verified rush-hour'));
  const saved = await library.mutate(masterPath, MASTER, mutation(before, 'save', { candidateId: candidate.id }));
  const [entry] = saved.entries;
  assert.deepEqual(entry, {
    id: entry.id, text: candidate.text, targetKey: candidate.targetKey, source: 'commented-resume',
  });
  assert.equal(saved.candidates.some(({ id }) => id === candidate.id), false);
  const storage = path.join(dataDir, 'experience-library.json');
  assert.equal((await fs.stat(storage)).mode & 0o777, 0o600);
  const raw = await fs.readFile(storage, 'utf8');
  assert.equal(JSON.parse(raw).version, 1);
  assert.doesNotMatch(raw, /Recorded|hand-off notes|resume\.tex/);

  const edited = await library.mutate(masterPath, MASTER, mutation(saved, 'save', {
    id: entry.id, source: 'manual', text: ' Verified rush-hour orders   before handoff. ',
  }));
  assert.deepEqual(edited.entries, [{ ...entry, text: 'Verified rush-hour orders before handoff.' }]);
  assert.deepEqual(await new ExperienceLibrary({ dataDir }).confirmed(masterPath), edited.entries);
  assert.equal(edited.candidates.some(({ id }) => id === candidate.id), false);

  const imported = path.join(path.dirname(masterPath), 'new-import', 'resume.tex');
  const independent = await library.review(imported, MASTER);
  assert.deepEqual(independent.entries, []);
  assert.notEqual(independent.revision, edited.revision);
  await assert.rejects(library.mutate(imported, MASTER, mutation(edited, 'remove', { id: entry.id })), { statusCode: 409 });
  await assert.rejects(library.mutate(masterPath, MASTER + '\n', mutation(edited, 'remove', { id: entry.id })), { statusCode: 409 });
  const removed = await library.mutate(masterPath, MASTER, mutation(edited, 'remove', { id: entry.id }));
  assert.deepEqual(removed.entries, []);
  assert.equal(removed.candidates.some(({ id }) => id === candidate.id), true);
});

test('serializes concurrent writes from separate instances and rejects stale or invalid edits', async (t) => {
  const { dataDir, masterPath, library } = await fixture(t);
  const before = await library.review(masterPath, MASTER);
  const targetKey = before.targets[0].key;
  const other = new ExperienceLibrary({ dataDir });
  const [first, stale] = await Promise.allSettled([
    library.mutate(masterPath, MASTER, mutation(before, 'save', { text: 'Trained new hires.', targetKey, source: 'chat' })),
    other.mutate(masterPath, MASTER, mutation(before, 'save', { text: 'Counted inventory.', targetKey })),
  ]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(stale.reason.statusCode, 409);
  const current = await other.review(masterPath, MASTER);
  assert.deepEqual(current.entries.map(({ text, source }) => [text, source]), [['Trained new hires.', 'chat']]);
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(current, 'save', {
    text: 'Trained more new hires.', targetKey: 'bad-key',
  })), { statusCode: 400 });
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(current, 'save', {
    text: 'Trained   new hires.', targetKey,
  })), { statusCode: 400 });
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(current, 'save', {
    text: 'x'.repeat(1201), targetKey,
  })), { statusCode: 400 });
  assert.deepEqual(await library.review(masterPath, MASTER), current);
  assert.deepEqual(await fs.readdir(dataDir), ['experience-library.json']);
});

test('preserves the original note and its chosen wording mode when reopened or retargeted', async (t) => {
  const { library, masterPath } = await fixture(t);
  const view = await library.review(masterPath, MASTER);
  const [role, project] = view.targets;
  assert.equal(role.organization, 'Example Cafe');
  assert.equal(role.sampleText, 'Recorded inventory counts.');
  const text = 'I counted orders daily. add that to my resume';
  const saved = await library.mutate(masterPath, MASTER, mutation(view, 'save', {
    text, targetKey: role.key, source: 'chat', wordingMode: 'polish', formattedText: 'Counted daily orders.',
  }));
  const { id } = saved.entries[0];
  assert.equal(saved.entries[0].text, text);
  assert.equal(saved.entries[0].wordingMode, 'polish');
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(saved, 'save', {
    id, wordingMode: 'invalid',
  })), { statusCode: 400 });
  const exact = await library.mutate(masterPath, MASTER, mutation(saved, 'save', { id, wordingMode: 'exact' }));
  const moved = await library.mutate(masterPath, MASTER, mutation(exact, 'save', { id, targetKey: project.key }));
  assert.deepEqual(moved.entries[0], { id, text, source: 'chat', targetKey: project.key, wordingMode: 'exact' });
  assert.deepEqual(await library.confirmed(masterPath), moved.entries);

  const polished = await library.mutate(masterPath, MASTER, mutation(moved, 'save', {
    id, wordingMode: 'polish', formattedText: '  Counted daily orders.  ',
  }));
  assert.equal(polished.entries[0].formattedText, 'Counted daily orders.');
  const preserved = await library.mutate(masterPath, MASTER, mutation(polished, 'save', { id }));
  assert.equal(preserved.entries[0].formattedText, 'Counted daily orders.');
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(preserved, 'save', {
    id, targetKey: role.key,
  })), { statusCode: 422 });
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(preserved, 'save', {
    id, text: 'I counted orders weekly',
  })), { statusCode: 422 });
  const reformatted = await library.mutate(masterPath, MASTER, mutation(preserved, 'save', {
    id, text: 'I counted orders weekly', targetKey: role.key, formattedText: 'Counted orders weekly.',
  }));
  assert.equal(reformatted.entries[0].formattedText, 'Counted orders weekly.');
  const backToExact = await library.mutate(masterPath, MASTER, mutation(reformatted, 'save', {
    id, wordingMode: 'exact',
  }));
  assert.equal(backToExact.entries[0].formattedText, undefined);

  await assert.rejects(library.mutate(masterPath, MASTER, mutation(backToExact, 'save', {
    id, formattedText: 123,
  })), { statusCode: 400 });
  await assert.rejects(library.mutate(masterPath, MASTER, mutation(backToExact, 'remove', {
    id, formattedText: 'Should fail.',
  })), { statusCode: 400 });
});

test('requires review when editing or moving a legacy polished entry without a bullet', async (t) => {
  const { dataDir, library, masterPath } = await fixture(t);
  const before = await library.review(masterPath, MASTER);
  const [role, project] = before.targets;
  const saved = await library.mutate(masterPath, MASTER, mutation(before, 'save', {
    text: 'I counted orders weekly.', targetKey: role.key,
  }));
  const { id } = saved.entries[0];
  const file = path.join(dataDir, 'experience-library.json');
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  Object.values(stored.masters)[0].entries[0].wordingMode = 'polish';
  await fs.writeFile(file, JSON.stringify(stored));

  const legacy = await library.review(masterPath, MASTER);
  assert.equal(legacy.entries[0].formattedText, undefined);
  const unchanged = await library.mutate(masterPath, MASTER, mutation(legacy, 'save', { id }));
  assert.deepEqual(unchanged.entries, legacy.entries);
  for (const edit of [{ text: 'I counted orders daily.' }, { targetKey: project.key }]) {
    await assert.rejects(library.mutate(masterPath, MASTER, mutation(unchanged, 'save', { id, ...edit })), {
      statusCode: 422,
    });
  }
  assert.deepEqual(await library.review(masterPath, MASTER), unchanged);

  const reviewed = await library.mutate(masterPath, MASTER, mutation(unchanged, 'save', {
    id, targetKey: project.key, text: 'I counted orders daily.', formattedText: 'Counted orders daily.',
  }));
  assert.equal(reviewed.entries[0].formattedText, 'Counted orders daily.');
  assert.equal(reviewed.entries[0].targetKey, project.key);
});

test('lists and updates the selected master through the local JSON API', async (t) => {
  const { dataDir, masterPath } = await fixture(t);
  const resumeRepoDir = path.dirname(masterPath);
  await fs.mkdir(resumeRepoDir);
  await fs.writeFile(masterPath, MASTER);
  await fs.writeFile(path.join(resumeRepoDir, 'second.tex'), String.raw`\section{Projects}\resumeItem{Checked daily totals.}`);
  const { server, config } = createCompanionServer({ config: { dataDir, resumeRepoDir } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/experiences`;
  const response = await fetch(endpoint);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const initial = await response.json();
  assert.equal(initial.master, 'resume.tex');
  const alternate = await (await fetch(endpoint + '?master=second.tex')).json();
  assert.equal(alternate.master, 'second.tex');
  assert.equal(alternate.candidates[0].text, 'Checked daily totals.');
  assert.equal((await fetch(endpoint + '?master=../resume.tex')).status, 404);
  const savePolished = (formattedText) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(mutation(initial, 'save', {
      text: 'I helped count 12 incoming orders.', targetKey: initial.targets[0].key,
      wordingMode: 'polish', formattedText,
    })),
  });
  assert.equal((await savePolished(undefined)).status, 422);
  assert.equal((await savePolished('   ')).status, 422);
  assert.equal((await savePolished('Helped count 50 incoming orders.')).status, 422);
  assert.equal((await savePolished('Led the count of 12 incoming orders.')).status, 422);
  assert.deepEqual(await (await fetch(endpoint)).json(), initial);
  const body = JSON.stringify(mutation(initial, 'save', {
    text: 'Counted incoming inventory.', targetKey: initial.targets[0].key,
  }));
  assert.equal((await fetch(endpoint, { method: 'POST', body })).status, 415);
  const post = () => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const saved = await post();
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).entries[0].source, 'manual');
  assert.equal((await post()).status, 409);
  config.resumeConfigured = false;
  assert.deepEqual(await (await fetch(endpoint)).json(), {
    master: null, revision: null, entries: [], candidates: [], targets: [],
  });
  assert.equal((await post()).status, 409);
});

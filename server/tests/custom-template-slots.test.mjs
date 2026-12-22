import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExperienceLibrary, experienceTargets } from '../experience-library.mjs';
import { applyLatexSlots, extractLatexSlots, resumeSections, visibleResumeBulletStarts } from '../latex-slots.mjs';
import { describeResumeSections } from '../resume-sections.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { applyStructuredEdits, describeStructuredEditDocument } from '../structured-edit-document.mjs';
import { prepareStructuredEdit } from '../structured-edit-plan.mjs';

const SINGLE = String.raw`\documentclass{article}
\newcommand{\stripe}[1]{%
  \par\addvspace{2pt}{\bfseries #1\par}\hrule}
\newcommand{\period}[4]{%
  \begin{tabular*}{\linewidth}{lr}
  \textbf{#1} & #2\\
  \emph{#3} & #4
  \end{tabular*}}
\begin{document}
\stripe{Professional Experience}
\period{North Press}{Remote}{Editor}{2021 -- Present}
\begin{itemize}
\item Proofread \textbf{45} editions.
\item Wrote weekly staff notes.
\end{itemize}
\period{South Press}{Remote}{Intern}{2018 -- 2020}
\begin{itemize}
\item Wrote weekly staff notes.
\end{itemize}
\stripe{Education}
\period{North College}{Local}{BA}{2018}
\begin{itemize}
\item Coursework in print history.
\end{itemize}
\end{document}`;

const COLUMNS = String.raw`\documentclass{article}
\newcommand\band[1]{\par\addvspace{6pt}\MakeUppercase{#1}\par}
\newcommand{\post}[3]{\par\textbf{#1}\par #2 \hfill #3\par}
\newcommand{\point}[1]{\par\hangindent=1em\makebox[1em][l]{\textemdash}#1\par}
\begin{document}
\begin{minipage}[t]{.3\textwidth}
\band{Contact}
\point{writer@example.test}
\band{References}
\point{Call the private referee.}
\end{minipage}
\begin{minipage}[t]{.6\textwidth}
\band{Publishing work}
\post{Assistant}{A \& B Books}{2022 -- Present}
\point{Inspected \textbf{50} prints.}
\point{Wrote weekly staff notes.}
\post{Trainee}{North Press}{2020 -- 2022}
\point{Wrote weekly staff notes.}
\end{minipage}
\point{Outside the column.}
\end{document}`;

async function reviewSuggestions(t, tex) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'custom-template-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  return new ExperienceLibrary({ dataDir }).review(path.join(dataDir, 'resume.tex'), tex);
}

for (const [layout, source] of [['custom heading and tabular roles', SINGLE], ['columns and hanging bullets', COLUMNS]]) {
  test(layout + ' preserve protected content and isolate suggestions and edits by job', async (t) => {
    const tex = source.replaceAll('\n', '\r\n');
    const { slots } = extractLatexSlots(tex);
    assert.deepEqual(slots.map((item) => item.id), ['B1', 'B2', 'B3']);
    assert.equal(slots[0].label, slots[1].label);
    assert.notEqual(slots[0].label, slots[2].label);
    const { document, savedTargets, context } = prepareStructuredEdit({
      tex, masterTex: tex, userTurns: [], privacy: createResumePrivacy(tex),
    });
    const bullets = document.targets.filter(({ operation }) => operation === 'rewrite_bullet');
    assert.equal(bullets.length, 3);
    assert.ok(bullets[0].roleId);
    assert.equal(bullets[0].roleId, bullets[1].roleId);
    assert.notEqual(bullets[0].roleId, bullets[2].roleId);
    assert.doesNotMatch(JSON.stringify(context), /Coursework|writer@|private referee|Outside/);
    assert.equal(savedTargets.length, document.targets.length);
    const review = await reviewSuggestions(t, tex);
    assert.equal(review.candidates.length, 3);
    assert.equal(review.targets.length, 2);
    assert.equal(review.candidates[1].targetKey, review.targets[0].key);
    assert.equal(review.candidates[2].targetKey, review.targets[1].key);
    assert.ok(review.targets.every((target) => !target.organization));
    const expected = tex.replace('Wrote weekly staff notes.', 'Prepared weekly staff notes.');
    const { latex } = applyStructuredEdits(tex, { operations: [
      { operation: 'rewrite_bullet', targetId: bullets[1].id, text: 'Prepared weekly staff notes.' },
    ] });
    assert.equal(latex, expected);
    assert.equal(applyLatexSlots(tex, [{ id: 'B2', latex: 'Prepared weekly staff notes.' }]).latex, expected);
    assert.deepEqual(experienceTargets(latex).map(({ key }) => key), review.targets.map(({ key }) => key));
  });
}

test('a custom section inside a column cannot be removed across its environment boundary', () => {
  const work = resumeSections(COLUMNS).find(({ title }) => title === 'Publishing work');
  assert.equal(COLUMNS.slice(work.bodyEnd, work.bodyEnd + 14), '\\end{minipage}');
  assert.equal(describeResumeSections(COLUMNS, 'version').editable, false);
  assert.equal(visibleResumeBulletStarts(COLUMNS).length, 5);
  assert.equal(describeStructuredEditDocument(COLUMNS).targets.some(({ operation }) => operation === 'append_bullet'), false);
});

test('custom macro inference ignores commented, nested, repeated, hidden and dated arguments', () => {
  const tex = String.raw`\newcommand{\banner}[1]{\section*{#1}}
\newcommand{\entry}[1]{\par\hangindent=2em\textbullet #1\par}
\newcommand{\duplicate}[1]{\item #1 and #1}
\newcommand{\hidden}[1]{\item \phantom{#1}}
% \newcommand{\notDefined}[1]{\item #1}
\begin{document}
\banner{Experience}
\entry{Read manuscripts.}
\duplicate{Repeated.}
\hidden{Concealed.}
\notDefined{Missing.}
\entry{2021 -- 2024}
\iffalse
\entry{Disabled.}
\fi
\textbf{
\entry{Nested.}
}
\banner{Education}
\entry{Protected.}
\end{document}`;
  assert.deepEqual(extractLatexSlots(tex).slots.map(({ content }) => content), ['Read manuscripts.']);
  assert.deepEqual(extractLatexSlots(tex.replace('Experience', 'Other work')).slots, []);
});

test('styled name and organization commands are not section delimiters', () => {
  const tex = String.raw`\newcommand{\display}[1]{\par\textbf{#1}\par}
\newcommand{\band}[1]{\section*{#1}}
\begin{document}
\display{Editor Name}
\band{Experience}
\display{Publisher}
\begin{itemize}
\item Edited manuscripts.
\end{itemize}
\band{Other}\vspace{2pt}
\begin{itemize}
\item Unrelated.
\end{itemize}
\end{document}`;
  assert.deepEqual(resumeSections(tex).map(({ title }) => title), ['Experience', 'Other']);
  assert.deepEqual(extractLatexSlots(tex).slots.map(({ content }) => content), ['Edited manuscripts.']);
});

test('a field-specific work section only exposes bullets under dated roles', () => {
  const tex = COLUMNS.replace('\\band{Publishing work}', '\\band{Publishing work}\n\\point{Introductory note.}')
    .replace('2020 -- 2022', 'Catalog');
  const { slots } = extractLatexSlots(tex);
  assert.equal(slots.length, 2);
  assert.ok(slots.every(({ label }) => label.includes('Assistant')));
});

test('commented headings isolate archived suggestions from active jobs and references', async (t) => {
  const tex = SINGLE.replace('\\stripe{Education}', String.raw`% \period{Old Press}{Local}{Reader}{2017}
% \item Read book proposals.
% \stripe{References}
% \item Reference contact.
\stripe{Education}`);
  const { candidates } = await reviewSuggestions(t, tex);
  assert.deepEqual(candidates.filter(({ source }) => source === 'commented-resume')
    .map(({ text, targetKey }) => [text, targetKey]), [['Read book proposals.', '']]);
});

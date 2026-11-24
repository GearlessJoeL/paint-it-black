import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyLatexSlots,
  extractLatexSlots,
  isInlineResumeLatex,
  visibleResumeBulletStarts,
} from '../latex-slots.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';

test('standard list achievements remain editable even when they mention a year', () => {
  const tex = String.raw`\begin{document}
\section{Experience}
\begin{itemize}
\item Store Manager (2021--2024)
\item Processed 2024 holiday returns accurately.
\item 2024--2025
\item Trained new colleagues on the returns policy.
\end{itemize}
\end{document}`;
  const { slots } = extractLatexSlots(tex);
  assert.deepEqual(slots.map(({ id, content }) => ({ id, content })), [
    { id: 'B1', content: 'Processed 2024 holiday returns accurately.' },
    { id: 'B2', content: 'Trained new colleagues on the returns policy.' },
  ]);
  assert.equal(applyLatexSlots(tex, [{ id: 'B1', latex: 'Handled 2024 holiday returns accurately.' }]).latex,
    tex.replace('Processed 2024', 'Handled 2024'));
});

test('every braced or plain skill item gets its own stable editable slot', () => {
  const tex = String.raw`\begin{document}
\section{\textbf{Skills \& Tools}}
\begin{itemize}
\item \textbf{Office:} Spreadsheets
\small{\item{\textbf{Tools:} Git, Docker}}
\item \textbf{Languages:} English, Spanish
\end{itemize}
\section{Work Experience}
\begin{itemize}
\item Coordinated day shifts.
\end{itemize}
\end{document}`;
  const slots = extractLatexSlots(tex).slots;
  assert.deepEqual(slots.map(({ id, kind }) => ({ id, kind })), [
    { id: 'SKILLS', kind: 'skills' },
    { id: 'SKILLS2', kind: 'skills' },
    { id: 'SKILLS3', kind: 'skills' },
    { id: 'B1', kind: 'bullet' },
  ]);
  const result = applyLatexSlots(tex, [{ id: 'SKILLS2', latex: String.raw`\textbf{Tools:} Docker, Git` }]);
  assert.equal(result.appliedCount, 1);
  assert.match(result.latex, /Tools:\} Docker, Git/);
  assert.match(result.latex, /Office:\} Spreadsheets/);
  assert.match(result.latex, /Languages:\} English, Spanish/);
  assert.deepEqual(visibleResumeBulletStarts(tex), [slots.at(-1).itemStart]);
});

test('edits can retain existing href and url links, with every target protected', () => {
  const tex = String.raw`\begin{document}
\section{Selected Projects (2025)}
\begin{itemize}
\item Delivered the \href{https://example.test/portfolio}{case study} and published \url{https://example.test/demo}.
\end{itemize}
\end{document}`;
  const original = extractLatexSlots(tex).slots[0];
  assert.equal(original.id, 'B1');
  assert.ok(isInlineResumeLatex(String.raw`\href{PBPRIVATE1END}{Portfolio}`));
  const keepLinks = original.content.replace('Delivered the', 'Completed the').replace('case study', 'portfolio project');
  assert.equal(applyLatexSlots(tex, [{ id: original.id, latex: keepLinks }]).latex, tex.replace(original.content, keepLinks));
  for (const latex of [
    original.content.replace('https://example.test/portfolio', 'https://example.test/other'),
    original.content.replace(' and published \\url{https://example.test/demo}', ''),
    original.content + String.raw` See \url{https://example.test/new}.`,
  ]) {
    assert.deepEqual(applyLatexSlots(tex, [{ id: original.id, latex }]), {
      latex: tex, appliedCount: 0, skippedIds: [original.id],
    });
  }
});

test('custom named section environments confine editable ranges and accept decorated localized headings', () => {
  const tex = String.raw`\begin{document}
\begin{rSection}{\textbf{Selected Projects (2025)}}
\begin{itemize}\item Assembled an exhibition catalog.\end{itemize}
\end{rSection}
\begin{itemize}\item Content outside an editable section.\end{itemize}
\begin{resumeSection}{\emph{工作经历}}
\begin{itemize}\item 协调服务台轮班。\end{itemize}
\end{resumeSection}
\begin{rSection}{\textbf{推荐人}}
\begin{itemize}\item Reference must stay private.\end{itemize}
\end{rSection}
\end{document}`;
  assert.deepEqual(extractLatexSlots(tex).slots.map(({ id, content }) => ({ id, content })), [
    { id: 'B1', content: 'Assembled an exhibition catalog.' },
    { id: 'B2', content: '协调服务台轮班。' },
  ]);
});

test('custom section commands protect later sections and allow wording edits around bare web links', () => {
  const tex = String.raw`\begin{document}
\textbf{Avery Example}\par
\rSection{Engineering Experience}
\resumeItem{Published \href{example.test/guide}{a maintenance guide} and \url{example.test/demo}.}
\rSection{Education}
\resumeItem{North Coast Technical College.}
\resumeSection{Software Experience}
\resumeItem{Updated the volunteer calendar.}
\rSection{References}
Contact Avery Reference at avery-reference@example.test.
\end{document}`;
  const { slots } = extractLatexSlots(tex);
  assert.deepEqual(slots.map(({ label }) => label), ['Engineering Experience', 'Software Experience']);
  const reworded = slots[0].content.replace('Published', 'Released');
  assert.equal(applyLatexSlots(tex, [{ id: 'B1', latex: reworded }]).latex, tex.replace('Published', 'Released'));
  assert.equal(applyLatexSlots(tex, [{ id: 'B1', latex: reworded.replace('/demo', '/other') }]).appliedCount, 0);
  assert.ok(!isInlineResumeLatex(String.raw`\url{file:///tmp/guide}`));
  const projection = createResumePrivacy(tex).projectLatex(tex);
  assert.match(projection, /maintenance guide/);
  assert.match(projection, /North Coast Technical College/);
  assert.doesNotMatch(projection, /Avery Example|Avery Reference|avery-reference/);
});

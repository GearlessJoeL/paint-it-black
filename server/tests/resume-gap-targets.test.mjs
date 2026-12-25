import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../config.mjs';
import { extractLatexSlots, isInlineResumeLatex, SOFTEN_OPEN, SOFTEN_CLOSE } from '../latex-slots.mjs';
import { createManualTexCompiler } from '../manual-tex-compiler.mjs';
import { applyGapChanges, resumeGapTargets } from '../resume-gap-targets.mjs';
import { applyStructuredEdits, describeStructuredEditDocument } from '../structured-edit-document.mjs';

const raw = String.raw;
const document = (body) => '\\documentclass{article}\n\\begin{document}\n' + body + '\n\\end{document}\n';
const scan = (source, usage) => resumeGapTargets(source, 'revision-a', usage);
const hide = ({ id }) => ({ id, action: 'hide' });
const soften = ({ id }) => ({ id, action: 'soften' });

test('a stand-alone fact with a styled source note can be hidden or de-emphasized without rewriting evidence', () => {
  const source = raw`\documentclass{article}
\newcommand{\sourceNote}[1]{{\color{grey}\fontsize{10pt}{15pt}\selectfont #1\par}}
\begin{document}
\textbf{Example Applicant}
\section{荣誉}
保留。
%---RANK---
\section*{季度排名}
\textbf{账号\#001}\hspace{12pt}白银 II，45 LP\hfill 胜率 51\%\par
\vspace{3pt}
\sourceNote{来源 \href{https://example.test/invisible}{联赛记录}。}
%---AWARDS---
\section{荣誉}
另一项。
\end{document}`.replaceAll('\n', '\r\n');
  const targets = scan(source);
  const rank = targets.find(({ label }) => label === '季度排名');
  assert.equal(rank.kind, 'section');
  assert.equal(rank.text, '账号#001 白银 II，45 LP 胜率 51% 来源 联赛记录。');
  const hidden = applyGapChanges(source, targets, [hide(rank)]);
  assert.equal(hidden.latex, source.slice(0, source.indexOf('%---RANK')) + source.slice(source.indexOf('%---AWARDS')));
  assert.equal(hidden.removesExperience, false);
  assert.deepEqual(hidden.changeSummary, ['已隐藏“季度排名”整节。']);
  const smaller = applyGapChanges(source, targets, [soften(rank)]).latex;
  assert.equal(smaller.replace(SOFTEN_OPEN, '').replace(SOFTEN_CLOSE, ''), source);
  assert.ok(smaller.includes('\\section*{季度排名}\r\n' + SOFTEN_OPEN));
  const next = scan(smaller);
  const updated = next.find(({ label }) => label === rank.label);
  assert.equal(updated.softened, true);
  assert.equal(updated.text, rank.text);
  assert.throws(() => applyGapChanges(smaller, next, [soften(updated)]), { statusCode: 400 });
  assert.equal(applyGapChanges(smaller, next, [hide(updated)]).latex, hidden.latex);
});

test('individual role bullets keep other entries, never leave an empty list, and remain editable', () => {
  const source = document(raw`\section{Experience}
\resumeSubheading{Library}{2020}{Assistant}{Town}
\resumeItemListStart
  \resumeItem{Two years of service.}
  \resumeItem{English \textbf{B1}.}
\resumeItemListEnd
\resumeSubheading{Bookshop}{2021}{Clerk}{Town}
\resumeItemListStart
  \resumeItem{Kept inventory.}
\resumeItemListEnd`);
  const targets = scan(source);
  assert.equal(targets.length, 3);
  assert.ok(targets.every(({ kind }) => kind === 'bullet'));
  const [tenure, english] = targets;
  const { latex } = applyGapChanges(source, targets, [soften(english), hide(tenure)]);
  assert.equal(latex, source.replace('  \\resumeItem{Two years of service.}\n', '')
    .replace('English \\textbf{B1}.', SOFTEN_OPEN + 'English \\textbf{B1}.' + SOFTEN_CLOSE));
  assert.deepEqual(scan(latex).map(({ softened }) => softened), [true, false]);
  const editable = describeStructuredEditDocument(latex).targets.find(({ text, operation }) =>
    operation === 'rewrite_bullet' && text === english.text);
  assert.equal(editable.role.organization, 'Library');
  const further = applyStructuredEdits(latex, { operations: [{ operation: 'rewrite_bullet', targetId: editable.id, text: 'English B1.' }] });
  assert.ok(further.latex.includes(SOFTEN_OPEN + 'English B1.' + SOFTEN_CLOSE));
  assert.equal(isInlineResumeLatex(SOFTEN_OPEN + 'Arbitrary change.' + SOFTEN_CLOSE), false);

  const all = applyGapChanges(source, targets, [hide(english), hide(tenure)]).latex;
  assert.match(all, /Library[\s\S]*Assistant[\s\S]*Bookshop[\s\S]*Kept inventory/);
  assert.equal(all.match(/\\resumeItemListStart/g).length, 1);
  assert.equal(all.match(/\\resumeItemListEnd/g).length, 1);
});

test('direct itemize and enumerate lists support single or multiple choices without widening model access', () => {
  const source = document(raw`\begin{rSection}{Languages}
\begin{itemize}\item French A2\end{itemize}
\end{rSection}
\section{Assessments}
\begin{enumerate}
  \item IELTS 5.5
  \item{Other information}
\end{enumerate}
\section{Summary}Preserved.`);
  assert.deepEqual(extractLatexSlots(source).slots.map(({ kind }) => kind), ['intro']);
  const targets = scan(source);
  assert.deepEqual(targets.map(({ kind }) => kind), ['section', 'bullet', 'bullet', 'section']);
  const [language, ielts, other] = targets;
  const { latex } = applyGapChanges(source, targets, [hide(language), soften(ielts), hide(other)]);
  assert.doesNotMatch(latex, /Languages|rSection|French|Other information/);
  assert.ok(latex.includes('\\item ' + SOFTEN_OPEN + 'IELTS 5.5' + SOFTEN_CLOSE));
  assert.equal(scan(latex)[0].softened, true);
  assert.equal(applyGapChanges(source, targets, [hide(language), hide(ielts), hide(other)]).latex,
    document('\\section{Summary}Preserved.'));
});

test('protect contacts, references, the applied experience, unsupported and opaque layouts', () => {
  const source = document(raw`\section{Contact}French A2
\section{References}English B1
\section{Summary}
\begin{itemize}\item Built a demo.\end{itemize}
\section{Experience}
\begin{itemize}\item Another role.\end{itemize}
\section{Misc}IELTS 5.5 test@example.test
\section{Skills}French B1\\English C2
\section{Certifications}Test 1\par Test 2
\section{Animated}English B1 \verb|opaque content|
\section{Private}\phantom{Test score}
\section{Unrelated}
\begin{itemize}\item A\item[Label] B\end{itemize}`);
  assert.deepEqual(scan(source, { version: 2, label: 'Summary', text: 'Added.' }).map(({ label }) => label), ['Experience']);
  assert.deepEqual(scan(source, { slotId: 'B2', text: 'Saved role.' }).map(({ label }) => label), ['Summary']);
  assert.deepEqual(scan(document(raw`\iftrue\section{Projects}Text.\fi`)), []);
  const targets = scan(source);
  const stale = resumeGapTargets(source, 'revision-b')[0];
  for (const changes of [[], [hide(stale)], [hide(targets[0]), soften(targets[0])], [{ id: targets[0].id, action: 'replace' }]]) {
    assert.throws(() => applyGapChanges(source, targets, changes), { statusCode: 400 });
  }
});

test('native PDF preserves the softened words at a smaller size, with unaffected siblings and no hidden entry', async (t) => {
  const compiler = createManualTexCompiler({ config: loadConfig() });
  const status = await compiler.status();
  if (!status.ready && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') return t.skip(status.reason);
  assert.equal(status.ready, true, status.reason);
  const source = document(raw`\renewcommand{\labelitemi}{$\bullet$}
\section*{Summary}French A2
\section*{Experience}
\begin{itemize}
  \item English B1
  \item IELTS 6
  \item Unchanged
\end{itemize}`);
  const targets = scan(source);
  const { latex } = applyGapChanges(source, targets, [soften(targets[0]), soften(targets[1]), hide(targets[2])]);
  const result = await compiler.compile({ latex });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(result.pdf), isEvalSupported: false });
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const { items } = await page.getTextContent();
    const height = (text) => items.find(({ str }) => str?.includes(text))?.height;
    const details = JSON.stringify(items.map(({ str, height }) => [str, height]));
    assert.equal(height('IELTS'), undefined);
    assert.ok(height('French') < height('Unchanged'), details);
    assert.ok(height('English') < height('Unchanged'), details);
  } finally {
    await task.destroy();
  }
});

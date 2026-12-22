import assert from 'node:assert/strict';
import test from 'node:test';
import { createPdfImportPrivacy, createResumePrivacy } from '../resume-privacy.mjs';
import { extractLatexSlots } from '../latex-slots.mjs';

const document = (body) => '\\begin{document}\n' + body + '\n\\end{document}';

test('stacked names are one private value across PDF import, repair and restoration', () => {
  const projection = createPdfImportPrivacy([
    'CV', ' Zoë ', '', ' O’Bright ', 'COMMUNICATIONS DIRECTOR', 'Contact', 'Pine Bay',
    'zoe_b@example.test', '+1 202 555 0180', 'example.test/zoe-b', 'Experience',
    'Directed the campaign at Bright Gallery.',
  ].join('\r\n'));
  assert.deepEqual(projection.contacts, ['Zoë O’Bright', 'zoe_b@example.test', '+1 202 555 0180', 'example.test/zoe-b']);
  assert.doesNotMatch(projection.text, /Zoë|O’Bright|example\.test|555/);
  assert.match(projection.text, /COMMUNICATIONS DIRECTOR/);
  assert.match(projection.text, /Bright Gallery/);
  const tokens = projection.text.match(/PBPRIVATE\d+END/g);
  assert.equal(tokens.length, 4);
  const restored = projection.restoreLatex(document(tokens.join(' \\quad ')));
  assert.equal(restored.match(/Zoë\s+O’Bright/g)?.length, 1);
  assert.equal(restored.match(/zoe\\_b@example\.test/g)?.length, 1);
  assert.doesNotMatch(restored, /PBPRIVATE|\\begin\{center\}/);
  assert.doesNotMatch(projection.projectLatex('Zoë O’Bright and Zoë_O’Bright'), /Zoë|O’Bright/);
  const recovered = projection.restoreLatex(document('A campaign.'));
  assert.equal(recovered.match(/Zoë O’Bright/g)?.length, 1);
});

test('title columns remain visible while the candidate is private, including repeated names', () => {
  for (const header of [
    'Jules Smith PROGRAM DIRECTOR', 'Jules Smith | PROGRAM DIRECTOR', 'Jules Smith\tPROGRAM DIRECTOR',
    'Jules Smith — PROGRAM DIRECTOR', 'Jules\nSmith • PROGRAM DIRECTOR',
  ]) {
    const projection = createPdfImportPrivacy(header + '\nWork History\nJules Smith staffed the Smith Library.');
    assert.deepEqual(projection.contacts, ['Jules Smith']);
    assert.doesNotMatch(projection.text, /Jules/);
    assert.match(projection.text, /PROGRAM DIRECTOR/);
    assert.match(projection.text, /staffed the Smith Library/);
    const restored = projection.restoreLatex(document(projection.text.split('\n')[0]));
    assert.equal(restored.match(/Jules Smith/g)?.length, 1);
    assert.equal(restored.match(/PROGRAM DIRECTOR/g)?.length, 1);
  }
});

test('a reference heading ends the PDF header and its private details are restored only in references', () => {
  const projection = createPdfImportPrivacy([
    'Reed, Julián', 'candidate@example.test', 'Julián Reed contributed to a group project.',
    'Professional References', 'Pat Example, ref@example.test', 'Publications', 'Program evaluation.',
  ].join('\n'));
  assert.deepEqual(projection.contacts, ['Reed, Julián', 'candidate@example.test']);
  assert.doesNotMatch(projection.text, /Reed|Pat Example|@/);
  assert.match(projection.text, /Program evaluation/);
  const restored = projection.restoreLatex(document('Program evaluation.'));
  assert.equal(restored.match(/ref@example.test/g)?.length, 1);
  assert.ok(restored.indexOf('ref@example.test') > restored.indexOf('\\section*{Professional References}'));
});

test('escaped contact URLs do not create a second contact header', () => {
  const projection = createPdfImportPrivacy('Jules North\nhttps://example.test/~jules_home\nSkills\nCuration');
  const restored = projection.restoreLatex(document(projection.text));
  assert.equal(restored.match(/example\.test/g)?.length, 1);
  assert.doesNotMatch(restored, /\\begin\{center\}/);
});

test('heading-first PDFs never treat the next line or section title as a name', () => {
  for (const title of ['Work History', 'Selected Projects', 'Professional Summary', 'Education', '工作经历']) {
    const text = 'Résumé\n' + title + '\nBlue Bay Gallery\nInstalled the print exhibition.';
    const projection = createPdfImportPrivacy(text);
    assert.deepEqual(projection.contacts, []);
    assert.equal(projection.text, text);
  }
});

test('mask custom TeX contact and reference blocks without losing the next column’s edit targets', () => {
  const source = String.raw`\documentclass{article}
\newcommand{\paneltitle}[1]{\par\large\textbf{#1}\par}
\begin{document}
\color{black}
{\fontsize{18}{20}\selectfont Alice Example\par}
\begin{minipage}[t]{.3\textwidth}
\paneltitle{Contact}
Private County, ST
alice@example.test
\paneltitle{References}
Private Referee
ref@example.test
\end{minipage}
\begin{minipage}[t]{.6\textwidth}
\paneltitle{Experience}
\begin{itemize}
\item Prepared a cash register training guide.
\end{itemize}
\paneltitle{Education}
Example State College
\end{minipage}
\end{document}`;
  const privacy = createResumePrivacy(source);
  const projected = privacy.projectLatex(source);
  assert.doesNotMatch(projected, /Alice|Private County|Private Referee|@/);
  assert.doesNotMatch(privacy.sanitizeText('Alice Example'), /Alice/);
  assert.match(projected, /Prepared a cash register training guide/);
  assert.match(projected, /Example State College/);
  assert.deepEqual(extractLatexSlots(projected).slots.map(({ content }) => content), ['Prepared a cash register training guide.']);
});

test('custom name headings cannot expose a candidate or end a references section', () => {
  const source = String.raw`\documentclass{article}
\newcommand{\displayName}[1]{\par\large\textbf{#1}\par}
\newcommand{\paneltitle}[1]{\par\textbf{#1}\par}
\begin{document}
\displayName{Alice Example}
\paneltitle{Contact}
Private City
\paneltitle{References}
\displayName{Protected Referee}
Private workplace
\paneltitle{Experience}
Prepared a cash register training guide.
\end{document}`;
  const projection = createResumePrivacy(source).projectLatex(source);
  assert.doesNotMatch(projection, /Alice|Private|Referee/);
  assert.match(projection, /Prepared a cash register training guide/);
});

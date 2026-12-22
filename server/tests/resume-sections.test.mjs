import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PDFParse } from 'pdf-parse';
import { loadConfig } from '../config.mjs';
import { createManualTexCompiler } from '../manual-tex-compiler.mjs';
import { applyResumeSectionChange, describeResumeSections } from '../resume-sections.mjs';

const base = 'base-fingerprint';
const raw = String.raw;
const list = (latex, usage) => describeResumeSections(latex, base, usage).sections;
const preview = (latex, change, usage) => applyResumeSectionChange(latex, base, usage, change);

test('command sections keep neighboring banners, comments, and document markup', () => {
  const source = raw`\documentclass{article}
\begin{document}
\begin{center}Avery Example\end{center}

%--------SUMMARY--------
\section*{Summary}
Summary text.

% Comment for the reader.
%--------REFERENCES--------
\section{References}
Reference text.
% Document end comment.
\end{document}
`;
  const [summary, references] = list(source);
  assert.deepEqual([summary.title, references.title], ['Summary', 'References']);
  const first = preview(source, { action: 'remove', sectionId: summary.id }).latex;
  assert.equal(first, source.replace('%--------SUMMARY--------\n\\section*{Summary}\nSummary text.\n\n', ''));
  const last = preview(first, { action: 'remove', sectionId: list(first)[0].id }).latex;
  assert.equal(last, first.replace('%--------REFERENCES--------\n\\section{References}\nReference text.\n', ''));
  const added = preview(last, { action: 'add', title: 'Community Work', bullets: ['Helped out.'] }).latex;
  assert.match(added, /\\section\{Community Work\}\n\\begin\{itemize\}\n  \\item Helped out\./);
  assert.match(added, /% Document end comment\.[\s\S]*\\end\{document\}/);
});

test('wrapped sections are added after matching closing commands and removed in full', () => {
  const source = raw`\begin{document}
%--------PROJECTS--------
\begin{rSection}{Projects}
Project details.
\end{rSection}

\begin{resumeSection}{Research}
Research details.
\end{resumeSection}

% Closing comment.
\end{document}`.replaceAll('\n', '\r\n');
  const [projects, research] = list(source);
  const added = preview(source, { action: 'add', title: 'Awards', bullets: ['Won first prize.'] }).latex;
  assert.match(added, /\\end\{resumeSection\}\r\n\r\n\\begin\{resumeSection\}\{Awards\}/);
  assert.match(added, /\\end\{resumeSection\}\r\n\r\n% Closing comment\./);
  const replaced = preview(source, { action: 'replace', sectionId: projects.id, title: 'Selected Projects', bullets: ['New details.'] }).latex;
  assert.match(replaced, /\\begin\{rSection\}\{Selected Projects\}[\s\S]*\\end\{rSection\}\r\n\r\n\\begin\{resumeSection\}\{Research\}/);
  assert.equal(preview(source, { action: 'remove', sectionId: research.id }).latex,
    source.replace('\\begin{resumeSection}{Research}\r\nResearch details.\r\n\\end{resumeSection}\r\n\r\n', ''));
});

test('the section editor rejects unsafe boundaries and ignores headings in comments and literals', () => {
  const docs = [
    raw`\begin{rSection}{Projects} details`,
    raw`\begin{rSection}{Projects}\begin{resumeSection}{Nested}details\end{resumeSection}\end{rSection}`,
    raw`\begin{rSection}{Projects}\begin{itemize}\item detail\end{rSection}\end{itemize}`,
    raw`\iftrue\section{Projects} details\fi`,
    raw`\begin{rSection}{Projects}\iftrue detail\end{rSection}\fi`,
    raw`\begin{rSection}{Projects} details\end{rSection}\vspace{8pt}`,
    raw`\begin{rSection}{Projects} details\end{rSection}\verb|footer|`,
  ];
  for (const body of docs) {
    const source = '\\begin{document}\n' + body + '\n\\end{document}';
    assert.equal(describeResumeSections(source, base).editable, false, source);
    assert.throws(() => preview(source, { action: 'add', title: 'Test', bullets: ['Example.'] }), { statusCode: 422 });
  }
  const source = raw`\begin{document}
% \section{Comment}
\iffalse\section{Hidden}\fi
\verb|\section{Literal}|
\section{Visible}
Content.
\end{document}`;
  assert.deepEqual(list(source).map(({ title }) => title), ['Visible']);
});

test('structured edits reuse direct lists, preserve spacing, and escape literal punctuation', () => {
  const source = raw`\begin{document}
\section{Work Experience}
\resumeSubheading{Company}{Date}{Role}{City}
\resumeItemListStart
  \resumeItem{Built a site.}
\resumeItemListEnd
\section{Technical Skills}
\vspace{4pt}
\begin{itemize}[leftmargin=0.1in, label={}]
  \item Go and C++.
\end{itemize}
\section{Highlights}
\vspace{8pt}
\begin{itemize}[leftmargin=0.2in]
  \item Direct bullet.
\end{itemize}
\end{document}`;
  const [work, skills] = list(source);
  const plain = raw`Looked at <x> | \example & escaped 60%.`;
  const changed = preview(source, { action: 'replace', sectionId: skills.id, title: 'TECHNICAL SKILLS', bullets: [plain] }).latex;
  assert.ok(changed.includes(raw`\section{TECHNICAL SKILLS}
\vspace{4pt}
\begin{itemize}[leftmargin=0.2in]
  \item Looked at \texttt{<}x\texttt{>} \textbar{} \textbackslash{}example \& escaped 60\%.
\end{itemize}`));
  assert.throws(() => preview(source, { action: 'replace', sectionId: work.id, title: ' highlights ', bullets: [plain] }),
    { statusCode: 400 });
  assert.throws(() => preview(source, { action: 'add', title: 'Title', bullets: ['text\twith a control'] }), { statusCode: 400 });
});

test('section IDs bind the base revision, distinguish duplicates, and map both applied experience formats', () => {
  const source = raw`\begin{document}
\section{Summary}
\begin{itemize}\item Wrote guides.\end{itemize}
\section{Experience}
\begin{itemize}\item Built scripts.\end{itemize}
\section{Awards}
Award A.
\section{AWARDS}
Award B.
\end{document}`;
  const [summary, experience, awardA, awardB] = list(source);
  assert.deepEqual([awardA.label, awardB.label], ['Awards (1)', 'AWARDS (2)']);
  assert.notEqual(awardA.id, awardB.id);
  assert.notEqual(describeResumeSections(source, 'latest').sections[0].id, summary.id);
  const appended = { version: 2, label: 'SUMMARY', text: 'New guide.' };
  const legacy = { slotId: 'B2', text: 'New script.' };
  assert.equal(list(source, appended)[0].appliedExperience, appended.text);
  assert.equal(list(source, legacy)[1].appliedExperience, legacy.text);
  const remove = preview(source, { action: 'remove', sectionId: experience.id }, legacy);
  assert.equal(remove.removesExperience, true);
  assert.match(remove.changeSummary.join(' '), /New script\./);
  assert.equal(preview(source, { action: 'remove', sectionId: experience.id }, appended).removesExperience, false);
});

test('section edits render the expected PDF text with the isolated native compiler', async (t) => {
  const compiler = createManualTexCompiler({ config: loadConfig() });
  const status = await compiler.status();
  if (!status.ready && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') {
    t.skip(status.reason);
    return;
  }
  assert.equal(status.ready, true, status.reason);

  async function renderText(latex) {
    const rendered = await compiler.compile({ latex });
    assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
    const pdf = new PDFParse({ data: new Uint8Array(rendered.pdf) });
    try {
      return (await pdf.getText()).text;
    } finally {
      await pdf.destroy();
    }
  }

  const template = await readFile(new URL('../../resume-sample/resume.tex', import.meta.url), 'utf8');
  const punctuated = raw`Compared <a> | \path with 60% coverage.`;
  const added = preview(template, { action: 'add', title: 'Community Projects', bullets: [punctuated] }).latex;
  const addedText = await renderText(added);
  assert.ok(addedText.includes('Community Projects'));
  assert.ok(addedText.includes(punctuated));
  const replaced = preview(added, { action: 'replace', sectionId: list(added).at(-1).id,
    title: 'Volunteer Work', bullets: ['Taught workshops.'] }).latex;
  const replacedText = await renderText(replaced);
  assert.match(replacedText, /Volunteer Work[\s\S]*Taught workshops\./);
  assert.doesNotMatch(replacedText, /Community Projects|60% coverage/);
  const removed = preview(replaced, { action: 'remove', sectionId: list(replaced).at(-1).id }).latex;
  const removedText = await renderText(removed);
  assert.match(removedText, /Work Experience/);
  assert.doesNotMatch(removedText, /Volunteer Work|Taught workshops/);
});

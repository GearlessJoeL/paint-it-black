import assert from 'node:assert/strict';
import test from 'node:test';
import { applyStructuredEdits, describeStructuredEditDocument } from '../structured-edit-document.mjs';

const RESUME = String.raw`\documentclass{article}
\begin{document}
\textbf{Alex Example} alex@example.test
\section{Highlights of Qualifications}
\begin{itemize}
  \item Coordinated community programs.
  % Keep this source note.
\end{itemize}
\section{Work Experience}
\resumeSubHeadingListStart
  \resumeSubheading{Main Library}{2022--2024}{Assistant}{Example City}
  \resumeItemListStart
    \resumeItem{Helped patrons find reference materials.}
  \resumeItemListEnd
  \resumeSubheading{City Archives}{2024--Present}{Coordinator}{Example City}
  \resumeItemListStart
    \resumeItem{Cataloged damaged records.}
  \resumeItemListEnd
\resumeSubHeadingListEnd
\section{Education}
\begin{itemize}
  \item Library Studies diploma.
\end{itemize}
\section{Skills}
\begin{itemize}[label={}]
  \small{\item{
    \textbf{Methods}: Archival research, inventory planning \\
    \textbf{Tools}: Data entry, spreadsheets
  }}
\end{itemize}
\section{References}
\begin{itemize}
  \item Jordan Example, jordan@example.test.
\end{itemize}
\end{document}
`;

test('renders structured edits within the original list and skills wrappers', () => {
  const revisionId = 'draft-v4';
  const { targets, sections } = describeStructuredEditDocument(RESUME, { revisionId });
  assert.equal(sections.find(({ name }) => name === 'Education').kind, 'protected');
  assert.ok(sections.every(({ name }) => name !== 'References'));
  const appendOverview = targets.find(({ operation, section }) => operation === 'append_bullet' && section.startsWith('Highlights'));
  assert.equal(appendOverview.roleId, null);
  const appendRole = targets.find(({ operation, role }) => operation === 'append_bullet' && role?.organization === 'City Archives');
  assert.deepEqual(appendRole.role, { organization: 'City Archives', dates: '2024--Present', title: 'Coordinator' });
  const rewrite = targets.find(({ operation, text }) => operation === 'rewrite_bullet' && text.startsWith('Cataloged'));
  assert.equal(rewrite.roleId, appendRole.roleId);
  const addSkills = targets.find(({ operation, text }) => operation === 'add_skills' && text.startsWith('Tools'));
  const operations = [
    { operation: 'append_bullet', targetId: appendOverview.id, text: 'Coordinated public access & outreach.' },
    { operation: 'append_bullet', targetId: appendRole.id, text: 'Indexed 50% of collection A_1.' },
    { operation: 'rewrite_bullet', targetId: rewrite.id, text: 'Cataloged damaged archival records.' },
    { operation: 'add_skills', targetId: addSkills.id, text: 'SPREADSHEETS, C#, R&D' },
  ];
  const { latex, applied } = applyStructuredEdits(RESUME, { revisionId, operations });
  const expected = RESUME
    .replace('  % Keep this source note.\n', '  % Keep this source note.\n  \\item Coordinated public access \\& outreach.\n')
    .replace('    \\resumeItem{Cataloged damaged records.}', [
      '    \\resumeItem{Cataloged damaged archival records.}',
      '    \\resumeItem{Indexed 50\\% of collection A\\_1.}',
    ].join('\n'))
    .replace('Data entry, spreadsheets', 'Data entry, spreadsheets, C\\#, R\\&D');
  assert.equal(latex, expected);
  assert.deepEqual(applied.map(({ text }) => text), [operations[0].text, operations[1].text, operations[2].text, 'C#, R&D']);
  assert.equal(applied[2].before, 'Cataloged damaged records.');

  const next = describeStructuredEditDocument(latex, { revisionId: 'draft-v5' });
  assert.ok(next.targets.some(({ roleId, operation }) => roleId === appendRole.roleId && operation === 'append_bullet'));
  assert.notEqual(next.revision, describeStructuredEditDocument(RESUME, { revisionId }).revision);
  assert.throws(() => applyStructuredEdits(latex, { revisionId, operations }), /stale/i);
  assert.throws(() => applyStructuredEdits(RESUME, { revisionId: 'other-draft-v4', operations }), /stale/i);
});

test('offers an append inside a recognized localized role and preserves CRLF', () => {
  const source = String.raw`\begin{document}
\begin{rSection}{Experiencia profesional}
\subsection*{Biblioteca Pública}
\begin{itemize}\item Atendí a visitantes.\end{itemize}
\end{rSection}
\end{document}`.replaceAll('\n', '\r\n');
  const { targets } = describeStructuredEditDocument(source);
  const target = targets.find(({ operation }) => operation === 'append_bullet');
  assert.equal(target.role.organization, 'Biblioteca Pública');
  const { latex } = applyStructuredEdits(source, {
    operations: [{ operation: target.operation, targetId: target.id, text: 'Preparé el catálogo.' }],
  });
  assert.match(latex, /Atendí a visitantes\.\r\n  \\item Preparé el catálogo\.\r\n\\end\{itemize\}/u);
  assert.doesNotMatch(latex, /(?<!\r)\n/);
});

test('renders grouped punctuation, TeX spacing, and literal tildes as distinct text', () => {
  const original = '\\textbf{Inventory tooling}, used Example~Toolkit and Model\\nobreakspace{}A with \\textasciitilde{}20 samples.';
  const source = RESUME.replace('Coordinated community programs.', original);
  const target = describeStructuredEditDocument(source).targets.find(({ operation, section }) =>
    operation === 'rewrite_bullet' && section.startsWith('Highlights'));
  assert.equal(target.text, 'Inventory tooling, used Example Toolkit and Model A with ~20 samples.');
  const edited = applyStructuredEdits(source, {
    operations: [{ operation: target.operation, targetId: target.id,
      text: 'Used Example Toolkit and Model A with ~20 samples.' }],
  });
  assert.equal(edited.latex, source.replace(original, 'Used Example Toolkit and Model A with \\textasciitilde{}20 samples.'));
});

test('withholds ambiguous appends and keeps linked, commented and protected slots unchanged', () => {
  const source = String.raw`\begin{document}
\section{Professional Highlights}
\begin{itemize}
\item Ran audits for the service desk.
\end{itemize}
\begin{itemize}
\item Reviewed \href{https://example.test/private}{approved guidance}.
\end{itemize}
\section{Projects}
\resumeSubheading{First role}{2024}{Auditor}{Example City}
\textbf{Unrecognized second heading}
\begin{itemize}
\item Wrote compliance updates. % Preserve reviewer note.
 Additional details continued on the next line.
\item Maintained review checklists.
\end{itemize}
\section{Education}
\begin{itemize}\item Professional qualification.\end{itemize}
\end{document}`;
  const { targets } = describeStructuredEditDocument(source);
  assert.deepEqual(targets.map(({ operation, roleId, text }) => [operation, roleId, text]), [
    ['rewrite_bullet', null, 'Ran audits for the service desk.'],
    ['rewrite_bullet', null, 'Maintained review checklists.'],
  ]);
});

test('rejects model commands, protected placeholders, duplicate targets and operation mismatches', () => {
  const { targets } = describeStructuredEditDocument(RESUME);
  const target = targets.find(({ operation }) => operation === 'rewrite_bullet');
  const rewrite = { operation: 'rewrite_bullet', targetId: target.id, text: 'Coordinated public programs.' };
  const apply = (...operations) => applyStructuredEdits(RESUME, { operations });
  for (const text of [String.raw`\textbf{Raw formatter}`, 'Two\nLines', 'Replace PBPRIVATE8END', 'Replace [PERSON_NAME]']) {
    assert.throws(() => apply({ ...rewrite, text }), /plain text/i);
  }
  assert.throws(() => apply(rewrite, rewrite), /only be used once/i);
  assert.throws(() => apply({ ...rewrite, operation: 'append_bullet' }), /stale/i);
  assert.throws(() => apply({ ...rewrite, targetId: 'B1' }), /stale/i);
  assert.equal(apply().latex, RESUME);
});

test('rewrites a simple profile paragraph without exposing layout or contact fields', () => {
  const original = String.raw`Coordinated R\&D programs and trained new colleagues.`;
  const source = String.raw`\documentclass{article}
\begin{document}
\begin{center}
\textbf{Alex Example}\\
alex@example.test
\end{center}
\section*{Professional Profile}
${original}

\section{Education}
Library Studies diploma.
\end{document}`;
  const target = describeStructuredEditDocument(source).targets[0];
  assert.equal(target.operation, 'rewrite_bullet');
  assert.equal(target.textKind, 'paragraph');
  assert.equal(target.text, 'Coordinated R&D programs and trained new colleagues.');
  assert.equal(target.roleId, null);
  const apply = (text) => applyStructuredEdits(source, {
    operations: [{ operation: 'rewrite_bullet', targetId: target.id, text }],
  });
  const rewritten = apply('Trained 60% of new R&D colleagues.');
  assert.equal(rewritten.latex, source.replace(original, String.raw`Trained 60\% of new R\&D colleagues.`));
  assert.equal(rewritten.applied[0].textKind, 'paragraph');
  assert.equal(describeStructuredEditDocument(rewritten.latex).targets[0].textKind, 'paragraph');
  for (const unsafe of ['Contact alex@example.test.', 'Call 202-555-0145.', 'Alex Example alternated shifts.',
    'Name: Another Person.', 'My site is https://example.test.']) {
    assert.throws(() => apply(unsafe), /without contact details/i);
  }
  for (const protectedText of [String.raw`\textbf{Leading programs.}`, String.raw`Leading programs.\\
  Trained new colleagues.`, 'First paragraph.\n\nSecond paragraph.', 'Contact alex@example.test.']) {
    assert.deepEqual(describeStructuredEditDocument(source.replace(original, protectedText)).targets, []);
  }
});

test('a reorder carries rewrites with the original bullets regardless of operation order', () => {
  const summary = items => [
    '\\begin{document}', '\\section{Summary of Qualifications}', '\\begin{itemize}',
    ...items.map(text => '  \\item{' + text + '}'),
    '\\end{itemize}', '\\end{document}',
  ].join('\r\n');
  const untouched = 'Trained \\textbf{staff}.';
  const tex = summary(['Filed reports.', untouched, 'Filed reports.']);
  const list = describeStructuredEditDocument(tex).targets.find(t => t.bulletIds);
  const [a, b, c] = list.bulletIds;
  const reorder = { operation: 'reorder_bullets', targetId: list.id, text: [b, a, c].join(', ') };
  const moved = { operation: 'rewrite_bullet', targetId: a, text: 'Filed **80%** of reports.' };
  const stationary = { operation: 'rewrite_bullet', targetId: c, text: 'Filed reports & records.' };
  const expected = summary([untouched, 'Filed \\textbf{80\\%} of reports.', 'Filed reports \\& records.']);
  for (const operations of [[reorder, moved, stationary], [stationary, moved, reorder]]) {
    const result = applyStructuredEdits(tex, { operations });
    assert.equal(result.latex, expected);
    assert.deepEqual(result.applied.map(t => t.targetId), operations.map(t => t.targetId));
  }
  const apply = (...operations) => applyStructuredEdits(tex, { operations });
  assert.throws(() => apply(moved, reorder, moved), /only be used once/);
  assert.throws(() => apply(moved, { ...reorder, text: [b, b, c].join(',') }), /exactly once/);
  assert.throws(() => apply(reorder, { operation: 'delete_bullet', targetId: b }), /overlap/);
});

test('supports inline **bold** formatting, delete_bullet, reorder_bullets, and rewrite_skills', () => {
  const richResume = RESUME.replace(
    '    \\resumeItem{Cataloged damaged records.}',
    [
      '    \\resumeItem{Cataloged \\textbf{500+} damaged records.}',
      '    \\resumeItem{Digitized archival maps for public search.}',
      '    \\resumeItem{Trained volunteers on intake logs.}',
    ].join('\n'),
  );
  const { targets } = describeStructuredEditDocument(richResume, { revisionId: 'v1' });
  const bullets = targets.filter(({ operation, role }) => operation === 'rewrite_bullet' && role?.organization === 'City Archives');
  assert.equal(bullets.length, 3);
  assert.equal(bullets[0].formattedText, 'Cataloged **500+** damaged records.');

  // 1. Inline **bold** compiles to \textbf{} with safe escaping.
  const boldEdit = applyStructuredEdits(richResume, {
    revisionId: 'v1',
    operations: [{ operation: 'rewrite_bullet', targetId: bullets[0].id, text: 'Cataloged **1,000+** records with **99% accuracy** & zero loss.' }],
  });
  assert.ok(boldEdit.latex.includes(String.raw`\resumeItem{Cataloged \textbf{1,000+} records with \textbf{99\% accuracy} \& zero loss.}`));

  // 2. delete_bullet removes a bullet cleanly and refuses deleting the last bullet of a list.
  const deleted = applyStructuredEdits(richResume, {
    revisionId: 'v1',
    operations: [{ operation: 'delete_bullet', targetId: bullets[1].id, text: '' }],
  });
  assert.ok(!deleted.latex.includes('Digitized archival maps'));
  assert.ok(deleted.latex.includes('Cataloged \\textbf{500+} damaged records.'));
  assert.ok(deleted.latex.includes('Trained volunteers on intake logs.'));
  assert.throws(() => applyStructuredEdits(richResume, {
    revisionId: 'v1',
    operations: bullets.map(({ id }) => ({ operation: 'delete_bullet', targetId: id, text: '' })),
  }), /at least one bullet/i);

  // 3. reorder_bullets swaps raw items preserving \textbf{} formatting.
  const listTarget = targets.find(({ operation, role }) => operation === 'append_bullet' && role?.organization === 'City Archives');
  assert.deepEqual(listTarget.bulletIds, bullets.map(({ id }) => id));
  const reordered = applyStructuredEdits(richResume, {
    revisionId: 'v1',
    operations: [{ operation: 'reorder_bullets', targetId: listTarget.id, text: [bullets[2].id, bullets[0].id, bullets[1].id].join(', ') }],
  });
  const idxTrained = reordered.latex.indexOf('Trained volunteers');
  const idxCataloged = reordered.latex.indexOf('Cataloged \\textbf{500+}');
  const idxDigitized = reordered.latex.indexOf('Digitized archival');
  assert.ok(idxTrained > 0 && idxTrained < idxCataloged && idxCataloged < idxDigitized);

  // 4. rewrite_skills replaces/deletes/reorders skills while preserving \textbf{Category}: prefix.
  const toolsTarget = targets.find(({ operation, text }) => operation === 'add_skills' && text.startsWith('Tools'));
  const rewrittenSkills = applyStructuredEdits(richResume, {
    revisionId: 'v1',
    operations: [{ operation: 'rewrite_skills', targetId: toolsTarget.id, text: 'Tools: Spreadsheets, Python, SQL' }],
  });
  assert.ok(rewrittenSkills.latex.includes(String.raw`\textbf{Tools}: Spreadsheets, Python, SQL`));
  assert.ok(!rewrittenSkills.latex.includes('Data entry'));
});

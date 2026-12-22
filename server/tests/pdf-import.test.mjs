import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileLatex } from '../latex.mjs';
import { inspectResumePdf } from '../pdf-extract.mjs';
import { pdfImportDocument, pdfImportIssue } from '../pdf-import.mjs';

test('only a complete body can be inserted into the local PDF conversion template', () => {
  for (const body of ['', '\\begin{document}Only a fragment', 'Only a fragment\\end{document}',
    '\\usepackage{extra}', '\\renewcommand{\\resumeItem}[1]{}']) {
    assert.throws(() => pdfImportDocument(body), /incomplete resume/);
  }
  const wrapped = pdfImportDocument('\\documentclass{book}\\begin{document}Valid body\\end{document}');
  assert.doesNotMatch(wrapped, /book/);
  assert.match(wrapped, /Valid body/);
});

test('a header and empty sections cannot pass read-back on a short resume', () => {
  const contact = ['Cam Parker', 'cam@example.test', '+1 202-555-0146'];
  const header = contact.join(' ') + '\nExperience\nEducation\nSkills';
  const source = header + '\nOrganized community workshops.';
  assert.match(pdfImportIssue(source, header, contact), /missing substantial/);
  assert.match(pdfImportIssue(source, source + ' PBPDFREFERENCESEND', contact), /contact header/);
  assert.equal(pdfImportIssue(source, source.replaceAll('-', '–'), contact), '');
});

test('native PDF conversion preserves searchable accented names and cities across roles', async (t) => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-import-'));
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));
  const body = String.raw`\begin{center}\textbf{Amélie Peña}\end{center}
\section{Experience}
\resumeSubheading{Café Nord}{2022 -- 2024}{Buyer}{Montréal}
\resumeItemListStart
\resumeItem{Tracked orders for 30 shops in Québec.}
\resumeItemListEnd
\resumeSubheading{Marché Sud}{2020 -- 2022}{Clerk}{Trois-Rivières}
\resumeItemListStart
\resumeItem{Served families on weekends.}
\resumeItemListEnd
\section{Projects}
\resumeSubheading{Market Study}{2024}{}{}
\resumeItemListStart
\resumeItem{Published monthly sales figures.}
\resumeItemListEnd`;
  await fs.writeFile(path.join(workDir, 'resume.tex'), pdfImportDocument(body));
  let result;
  try {
    result = await compileLatex({ workDir });
  } catch (error) {
    if (error.code === 'ENOENT' && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') return t.skip('TeX is unavailable');
    throw error;
  }
  assert.ok(result.ok, JSON.stringify(result.logSummary.errors));
  assert.equal(result.logSummary.hasSevereOverfull, false);
  const { text, pageCount } = await inspectResumePdf(await fs.readFile(path.join(workDir, 'resume.pdf')));
  assert.equal(pageCount, 1);
  for (const value of ['Amélie Peña', 'Café Nord', 'Montréal', 'Québec', 'Marché Sud', 'Trois-Rivières']) {
    assert.ok(text.includes(value), text);
  }
});

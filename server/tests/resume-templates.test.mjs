import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyResumeTemplate, resumeTemplateId, RESUME_TEMPLATES } from '../../extension/shared/resume-templates.js';
import { RENDERCV_DESIGNS } from '../../extension/shared/rendercv-designs.js';
import { loadConfig } from '../config.mjs';
import { compileLatex, pdfLatexInput } from '../latex.mjs';
import { createManualTexCompiler, validateManualTexSource } from '../manual-tex-compiler.mjs';
import { inspectResumePdf } from '../pdf-extract.mjs';
import { pdfImportDocument } from '../pdf-import.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { describeStructuredEditDocument } from '../structured-edit-document.mjs';

const sample = await readFile(new URL('../../resume-sample/resume.tex', import.meta.url), 'utf8');
const body = source => source.slice(source.indexOf('\\begin{document}'));
const ids = RESUME_TEMPLATES.map(({ id }) => id);

test('all upstream designs have distinct local styles and packaged PDF previews', async () => {
  assert.deepEqual([...ids].sort(), Object.keys(RENDERCV_DESIGNS).sort());
  const previews = new Set();
  for (const id of ids) {
    const image = await readFile(new URL(`../../extension/shared/template-previews/${id}.png`, import.meta.url));
    assert.equal(image.toString('ascii', 1, 4), 'PNG');
    previews.add(image.toString('base64'));
  }
  assert.equal(previews.size, ids.length);
});

test('template changes keep the body, edit targets, role attribution and contact masking intact', () => {
  const targets = source => describeStructuredEditDocument(source).targets.map(
    ({ id, bulletIds, ...stable }) => stable);
  const original = targets(sample);
  assert.ok(original.some(target => target.roleId));
  let current = sample;
  for (const id of ids) {
    current = applyResumeTemplate(current, id);
    assert.equal(resumeTemplateId(current), id);
    assert.equal(validateManualTexSource(current), null);
    assert.equal(current, applyResumeTemplate(sample, id));
    assert.equal(current, applyResumeTemplate(current, id));
    assert.equal(body(current), body(sample));
    assert.deepEqual(targets(current), original);
    assert.doesNotMatch(createResumePrivacy(current).projectLatex(current), /jane\.doe@example\.com/);
    assert.equal(applyResumeTemplate(current, 'original'), sample);
  }
});

test('tight line spacing uses compact headings without changing text size, margins or the original template', () => {
  for (const spacing of ['\\setstretch{0.92}', '\\linespread{.96}']) {
    const compact = sample.replace('\\setstretch{1.0}', spacing);
    for (const id of ids) {
      const styled = applyResumeTemplate(compact, id);
      assert.equal(resumeTemplateId(styled), id);
      assert.ok(styled.includes('\\fontsize{21pt}{24pt}'));
      assert.ok(styled.includes('\\titlespacing*{\\section}{0pt}{6pt}{0pt}'));
      assert.equal(body(styled), body(compact));
      assert.equal(applyResumeTemplate(styled, 'original'), compact);
    }
  }
  const standard = '% \\setstretch{0.92}\n' + sample;
  assert.ok(applyResumeTemplate(standard, 'opal').includes('\\fontsize{26pt}{29pt}'));
});

test('switches preserve handwritten changes and skip fake document boundaries', () => {
  const source = [
    '% \\begin{document}', '\\documentclass{article}',
    '\\iffalse\\begin{document}\\fi', '\\begin{document}',
    '\\begin{verbatim}', '\\begin{document}', '\\end{verbatim}',
    '\\section{Skills}', 'Design', '\\end{document}', '',
  ].join('\r\n');
  const ink = applyResumeTemplate(source, 'ink');
  assert.equal(resumeTemplateId(ink), 'ink');
  assert.ok(ink.indexOf('\\fi') < ink.indexOf('% Paint It Black template'));
  const edited = ink.replace('Design', 'Writing');
  assert.equal(applyResumeTemplate(applyResumeTemplate(edited, 'opal'), 'original'), source.replace('Design', 'Writing'));
  assert.equal(applyResumeTemplate(ink.replaceAll('\r\n', '\n'), 'original'), source.replaceAll('\r\n', '\n'));
  assert.throws(() => applyResumeTemplate(ink.replace('pibAccent', 'custom'), 'original'), /block has been edited/);
  assert.throws(() => applyResumeTemplate(ink.replace('% End', 'Extra work\r\n% End'), 'ember'), /block has been edited/);
  assert.throws(() => applyResumeTemplate(ink.replace('% Paint It Black', '% Changed'), 'classic'), /block has been edited/);
  assert.throws(() => applyResumeTemplate(source + '\\begin{document}', 'ink'), /Complete/);
  assert.throws(() => applyResumeTemplate(sample + 'ê'.repeat(256 * 1024), 'ink'), /512 KiB/);
  for (const id of ['constructor', '__proto__', 'classic\n\\input{example}', {}, null]) {
    assert.throws(() => applyResumeTemplate(source, id), /available resume template/);
  }
});

test('native TeX produces a searchable one-page sample in each template', async t => {
  const compiler = createManualTexCompiler({ config: loadConfig() });
  const status = await compiler.status();
  if (!status.ready && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') return t.skip(status.reason);
  assert.equal(status.ready, true, status.reason);
  for (const id of ids) {
    const render = await compiler.compile({ latex: applyResumeTemplate(sample, id) });
    assert.equal(render.ok, true, id + ' ' + JSON.stringify(render.diagnostics));
    assert.equal(render.logSummary.hasSevereOverfull, false, id);
    const { text, pageCount } = await inspectResumePdf(render.pdf);
    assert.equal(pageCount, 1, id);
    assert.match(text, /Service Ticket Board/);
    assert.match(text, /jane\.doe@example\.com/);
    assert.match(text, /GitHub Actions/);
  }
});

test('the pdfLaTeX prefix accepts only plain application filenames', () => {
  for (const name of ['resume.tex', 'resume-build-2ace14.tex']) {
    assert.equal(pdfLatexInput(name).at(-1), name);
    assert.equal(pdfLatexInput(name, true).at(-1), name);
  }
  for (const name of ['a.tex\\end{document}', '../a.tex', 'a%hidden.tex', '-jobname=a.tex']) {
    assert.throws(() => pdfLatexInput(name), /plain TeX filename/);
  }
});

test('word boundaries survive font changes and kerning in every template and both compilers', async t => {
  const compiler = createManualTexCompiler({ config: loadConfig() });
  const status = await compiler.status();
  if (!status.ready && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') return t.skip(status.reason);
  assert.equal(status.ready, true, status.reason);
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'paint-text-extraction-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const source = pdfImportDocument(String.raw`\begin{center}
\textbf{\Huge Zoë Taylor} \\
\href{mailto:test@example.com}{test@example.com}
\end{center}
\section{Work Experience}
\resumeSubheading{Technical Office}{2025 -- 2026}{Founding Engineer}{Toronto, Canada}
\resumeItemListStart
\resumeItem{AWS/Azure and \textbf{AWS EKS} clusters with \textbf{AWS DynamoDB} and \textbf{RBAC} controls.}
\resumeItem{Technology and café workflows --- \textbf{AWS}, WiFi, FastAPI and PDF.}
\resumeItemListEnd
\section{Skills}
\textbf{Testing}: AWS, offline, office, traffic, file.\par
\parbox{18em}{Compared peak-flow rates and high-water alerts with flood-depth measurements.}`);
  const expected = `Zoë Taylor
test@example.com
Work Experience
Technical Office 2025 – 2026
Founding Engineer Toronto, Canada
• AWS/Azure and AWS EKS clusters with AWS DynamoDB and RBAC controls.
• Technology and café workflows — AWS, WiFi, FastAPI and PDF.
Skills
Testing: AWS, offline, office, traffic, file.
Compared peak-flow rates and high-water alerts with flood-depth measurements.`;
  // Keep every word boundary and punctuation mark. Only the style of a
  // heading, list marker or whitespace can vary across these designs.
  const normalize = value => value.trim().toLowerCase().replace(/[◦⋄]/g, '•').replace(/\s+/g, ' ');
  async function verify(bytes, label) {
    const { pageCount, text } = await inspectResumePdf(bytes);
    assert.equal(pageCount, 1, label);
    assert.equal(normalize(text), normalize(expected), label);
    if (process.env.PAINT_PYPDF_PYTHON) {
      const extracted = execFileSync(process.env.PAINT_PYPDF_PYTHON, ['-I', '-c',
        'import io, sys, pypdf; print(pypdf.PdfReader(io.BytesIO(sys.stdin.buffer.read())).pages[0].extract_text())',
      ], { input: bytes, encoding: 'utf8', timeout: 10000 });
      assert.equal(normalize(extracted), normalize(expected), label + ' (pypdf)');
    }
  }
  for (const id of ['original', ...ids]) {
    const latex = applyResumeTemplate(source, id);
    const render = await compiler.compile({ latex });
    assert.equal(render.ok, true, id + ' ' + JSON.stringify(render.diagnostics));
    await verify(render.pdf, id);
  }
  const file = path.join(workDir, 'resume.tex');
  const latex = applyResumeTemplate(source, 'harvard');
  await writeFile(file, latex);
  const result = await compileLatex({ workDir });
  assert.equal(result.ok, true, JSON.stringify(result.logSummary.errors));
  await verify(await readFile(result.pdfPath), 'file-based import');
  assert.equal(await readFile(file, 'utf8'), latex);
});

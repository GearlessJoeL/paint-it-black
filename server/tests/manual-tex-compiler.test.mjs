import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PDFParse } from 'pdf-parse';
import { loadConfig } from '../config.mjs';
import { createManualTexCompiler, validateManualTexSource } from '../manual-tex-compiler.mjs';

function document(body, preamble = '') {
  return '\\documentclass{article}\n' + preamble + '\\begin{document}\n' + body + '\n\\end{document}\n';
}

function readSample() {
  return fs.readFile(new URL('../../resume-sample/resume.tex', import.meta.url), 'utf8');
}

test('manual TeX validation reports the source line without returning private text', async () => {
  const latex = document('Friendly fixture.\n\\input{fictional-secret-path.tex}');
  const error = validateManualTexSource(latex);
  assert.deepEqual(error, { line: 4, message: '\\input is unavailable in the isolated LaTeX renderer.', severity: 'error' });
  assert.equal(validateManualTexSource('unclosed {').severity, 'error');
  assert.equal(validateManualTexSource(document('é'.repeat(262144))).severity, 'error');

  const compiler = createManualTexCompiler({ config: {} });
  assert.deepEqual(await compiler.compile({ latex }), { ok: false, diagnostics: [error] });
  const cancelled = await compiler.compile({ latex: document('Fixture.'), signal: AbortSignal.abort() });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.diagnostics[0].message, /cancelled or timed out/);
});

test('manual TeX validation allows known package and template syntax', async () => {
  const latex = document('Friendly fixture \\faFile. $\\alpha_i$.', '\\usepackage{hyperref}\n\\input{glyphtounicode}\n');
  assert.equal(validateManualTexSource(latex), null);
  const invalidPackage = validateManualTexSource(document('Example.', '\\usepackage{./localfixture}\n'));
  assert.equal(invalidPackage.line, 2);
  assert.match(invalidPackage.message, /without local paths/);
  assert.equal(validateManualTexSource(await readSample()), null);
});

test('native manual renderer verifies file isolation and reads the actual PDF page count', async (t) => {
  const compiler = createManualTexCompiler({ config: loadConfig() });
  const status = await compiler.status();
  if (!status.ready && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') {
    t.skip(status.reason);
    return;
  }
  assert.equal(status.ready, true, status.reason);

  const one = await compiler.compile({ latex: document(String.raw`First page. See section \ref{example}.\section{Example}\label{example}`) });
  assert.equal(one.ok, true, JSON.stringify(one.diagnostics));
  assert.equal(one.pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(one.logSummary.pageCount, 1);
  assert.equal(one.logSummary.isOnePage, true);
  const parsed = new PDFParse({ data: new Uint8Array(one.pdf) });
  try {
    assert.match((await parsed.getText()).text, /See section 1\./);
  } finally {
    await parsed.destroy();
  }

  const two = await compiler.compile({ latex: document(String.raw`\typeout{bwrap: synthetic note}First page.\newpage Second page.`) });
  assert.equal(two.ok, true, JSON.stringify(two.diagnostics));
  assert.equal(two.logSummary.pageCount, 2);
  assert.equal(two.logSummary.isOnePage, false);
  assert.equal(two.diagnostics.some(({ severity }) => severity === 'warning'), true);

  const invalid = await compiler.compile({ latex: document('Statement.\n\\unavailableFixtureCommand{private marker}') });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.diagnostics[0], { line: 4, message: 'Unknown LaTeX command.', severity: 'error' });
  assert.doesNotMatch(JSON.stringify(invalid), /private marker|unavailableFixtureCommand/);
});

test('native manual renderer can compile the bundled resume sample locally', async (t) => {
  const compiler = createManualTexCompiler({ config: loadConfig() });
  const status = await compiler.status();
  if (!status.ready) {
    t.skip(status.reason);
    return;
  }
  const rendered = await compiler.compile({ latex: await readSample() });
  assert.equal(rendered.ok, true, JSON.stringify(rendered.diagnostics));
  assert.equal(rendered.logSummary.pageCount, 1);
});

test('native manual renderer enforces deadline, cancellation, output cap, and scratch cleanup', async (t) => {
  if (process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') {
    t.skip('Set PAINT_REQUIRE_NATIVE_TEX=1 to exercise native resource controls.');
    return;
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-tex-resource-test-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const compiler = createManualTexCompiler({ config: loadConfig(), maxPdfBytes: 32 * 1024 });
  const status = await compiler.status();
  assert.equal(status.ready, true, status.reason);
  assert.deepEqual(await fs.readdir(tmp), []);

  const latex = document(Array.from({ length: 100 }, (_, index) => 'Fictional notebook page ' + (index + 1) + '.').join('\n\\newpage\n'));
  const cancelled = new AbortController();
  const running = compiler.compile({ latex, signal: cancelled.signal });
  let staged = false;
  for (let attempt = 0; attempt < 20 && !staged; attempt += 1) {
    const [directory] = await fs.readdir(tmp);
    if (directory) staged = (await fs.readdir(path.join(tmp, directory)).catch(() => [])).includes('resume.tex');
    if (!staged) await delay(2);
  }
  await delay(5);
  cancelled.abort();
  assert.equal((await running).diagnostics[0].message, 'Rendering was cancelled.');
  assert.equal(staged, true);
  assert.deepEqual(await fs.readdir(tmp), []);

  const deadline = await compiler.compile({ latex, deadline: Date.now() + 20 });
  assert.equal(deadline.ok, false);
  assert.match(deadline.diagnostics[0].message, /time limit|timed out/);
  assert.deepEqual(await fs.readdir(tmp), []);

  const oversized = await compiler.compile({ latex });
  assert.deepEqual(oversized, { ok: false, diagnostics: [{ message: 'The rendered PDF exceeds the 32768-byte limit.', severity: 'error' }] });
  assert.deepEqual(await fs.readdir(tmp), []);
});

test('isolated macOS XeLaTeX previews preserve Unicode text and enforce the manual source checks', async (t) => {
  if (process.platform !== 'darwin') return t.skip('The optional XeLaTeX path uses the macOS sandbox.');
  const config = loadConfig();
  const compiler = createManualTexCompiler({ config });
  const status = await compiler.status();
  if (!status.ready && process.env.PAINT_REQUIRE_NATIVE_TEX !== '1') return t.skip(status.reason);
  assert.equal(status.ready, true, status.reason);
  if (!config.texliveDirs.some((dir) => existsSync(path.join(dir, 'xelatex')))) {
    return t.skip('This installation does not include XeLaTeX.');
  }
  const preamble = String.raw`\usepackage{fontspec,xcolor}
\setmainfont{Heiti SC Light}
`;
  const text = '英语水平 B1';
  const blocked = await compiler.compile({ latex: document(text + '\\input{private.tex}', preamble) });
  assert.equal(blocked.ok, false);
  assert.match(blocked.diagnostics[0].message, /input is unavailable/);
  const result = await compiler.compile({ latex: document(text, preamble) });
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.equal(result.logSummary.pageCount, 1);
  const parsed = new PDFParse({ data: new Uint8Array(result.pdf) });
  try {
    assert.match((await parsed.getText()).text.replace(/\s/g, ''), /英语水平B1/);
  } finally {
    await parsed.destroy();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TailorService } from '../tailor-service.mjs';
import { applyResumeTemplate, resumeTemplateId } from '../../extension/shared/resume-templates.js';
import { buildImportFolderName, createResumeSetup, MAX_RESUME_UPLOAD_BYTES } from '../resume-setup.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';
import { ResumeLibrary } from '../resume-library.mjs';

const LATEX = '\\documentclass{article}\n\\begin{document}Alex Example. Team member at Example Cafe, 2022--2025.\\end{document}\n';
const PDF = Buffer.from('%PDF-1.7\nfictional PDF fixture');
const FACTS = 'Alex Example\nalex@example.test\nExample Cafe, Team Member, 2022--2025\nServed customers and prepared orders.\nReferences\nCasey Reviewer, reference@private.test';
function assertPrivateImportPrompt(prompt) {
  assert.match(prompt, /PBPRIVATE\d+END/);
  assert.match(prompt, /Example Cafe, Team Member, 2022--2025/);
  assert.match(prompt, /Served customers and prepared orders/);
  assert.doesNotMatch(prompt, /Alex Example|alex@example\.test|Casey Reviewer|reference@private\.test/);
}
const upload = (format = 'tex', bytes = Buffer.from(LATEX)) => ({ filename: `my-resume.${format}`, format, contentBase64: bytes.toString('base64') });
const onePage = { ok: true, logSummary: { isOnePage: true, pageCount: 1, errors: [] } };

async function fixture(t, overrides = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-resume-test-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const config = { dataDir, resumeRepoDir: '', resumeConfigured: false, resumeSource: 'unconfigured', extraPathDirs: [], ...overrides };
  const calls = [];
  const registry = { get: () => ({ runStructuredPrompt: async (options) => { calls.push(options); return { data: { latex: LATEX } }; } }) };
  const compileCalls = [];
  const compiler = async (options) => {
    compileCalls.push(options);
    await fs.writeFile(path.join(options.workDir, 'resume.pdf'), '%PDF-1.7 compiled fixture');
    await fs.writeFile(path.join(options.workDir, 'resume.aux'), 'compile scratch');
    return onePage;
  };
  const texPreparer = async () => ({ texBin: '/fictional/managed-tex/bin' });
  return { config, registry, calls, compileCalls, compiler, texPreparer, extractPdfText: async () => FACTS,
    inspectPdf: async () => ({ text: FACTS, pageCount: 1 }) };
}

test('no resume is selected automatically, including when a TeX file happens to exist', async (t) => {
  const deps = await fixture(t);
  deps.config.resumeRepoDir = path.join(deps.config.dataDir, 'unselected');
  await fs.mkdir(deps.config.resumeRepoDir);
  await fs.writeFile(path.join(deps.config.resumeRepoDir, 'resume.tex'), LATEX);
  assert.equal((await createResumeSetup(deps).getStatus()).resumeConfigured, false);
});

test('LaTeX import prepares packages, compiles locally, and preserves prior files and settings', async (t) => {
  const deps = await fixture(t);
  const previous = path.join(deps.config.dataDir, 'previous');
  await fs.mkdir(previous);
  await fs.writeFile(path.join(previous, 'resume.tex'), 'Previous user resume');
  await fs.writeFile(path.join(deps.config.dataDir, 'config.json'), JSON.stringify({ unrelated: 'kept', resumeRepoDir: previous }));
  deps.config.resumeRepoDir = previous;
  deps.config.resumeConfigured = true;
  let preflight;
  deps.texPreparer = async (options) => { preflight = options; return { texBin: '/fictional/managed-tex/bin' }; };
  const setup = createResumeSetup(deps);
  const result = await setup.importResume(upload());
  assert.equal(result.resumeConfigured, true);
  assert.match(path.basename(result.resumeRepoDir), /^my-resume-\d{4}-\d{2}-\d{2}-[0-9a-f]{4}$/);
  assert.notEqual(result.resumeRepoDir, previous);
  assert.equal(await fs.readFile(path.join(previous, 'resume.tex'), 'utf8'), 'Previous user resume');
  assert.equal(deps.calls.length, 0, 'TeX import must not invoke an AI agent');
  assert.equal(preflight.dataDir, deps.config.dataDir);
  assert.equal(preflight.env.openin_any, 'p');
  assert.equal(deps.compileCalls[0].env.openout_any, 'p');
  assert.equal(deps.compileCalls[0].env.shell_escape, 'f');
  assert.ok(deps.compileCalls[0].env.PATH.startsWith('/fictional/managed-tex/bin' + path.delimiter));
  assert.deepEqual((await fs.readdir(result.resumeRepoDir)).sort(), ['SKILL.md', 'original.tex.txt', 'resume-import.json', 'resume.pdf', 'resume.tex']);
  const source = JSON.parse(await fs.readFile(path.join(result.resumeRepoDir, 'resume-import.json'), 'utf8'));
  assert.equal(source.filename, upload().filename);
  const saved = JSON.parse(await fs.readFile(path.join(deps.config.dataDir, 'config.json'), 'utf8'));
  assert.equal(saved.unrelated, 'kept');
  assert.equal(saved.resumeSource, 'user');
  assert.equal(saved.texBin, '/fictional/managed-tex/bin');
  assert.equal(saved.resumeRepoDir, result.resumeRepoDir);
  assert.deepEqual(saved.resumeLibraryRoots, [previous]);
  assert.equal((await setup.getStatus()).resumeConfigured, true);
  const again = await setup.importResume(upload());
  assert.notEqual(again.resumeRepoDir, result.resumeRepoDir);
  assert.equal(await fs.readFile(path.join(result.resumeRepoDir, 'resume.tex'), 'utf8'), LATEX);
});

test('a detached import prepares another master without changing the active resume', async (t) => {
  const deps = await fixture(t);
  const setup = createResumeSetup(deps);
  const first = await setup.importResume(upload());
  const configPath = path.join(deps.config.dataDir, 'config.json');
  const previous = await fs.readFile(configPath, 'utf8');
  const second = await setup.importResume({ ...upload(), activate: false });
  assert.notEqual(second.resumeRepoDir, first.resumeRepoDir);
  assert.equal(await fs.readFile(path.join(second.resumeRepoDir, 'resume.tex'), 'utf8'), LATEX);
  assert.equal(deps.config.resumeRepoDir, first.resumeRepoDir);
  assert.equal(await fs.readFile(configPath, 'utf8'), previous);
});

test('a reviewed multi-page TeX import replaces the master only after activation', async (t) => {
  const deps = await fixture(t);
  const setup = createResumeSetup(deps);
  const first = await setup.importResume(upload());
  const library = new ResumeLibrary({ config: deps.config });
  const firstMaster = (await library.list()).items.find((item) => item.active);
  const compile = deps.compiler;
  deps.compiler = async (options) => {
    const result = await compile(options);
    return { ...result, logSummary: { pageCount: 2, isOnePage: false } };
  };
  const secondSetup = createResumeSetup(deps);
  const staged = await secondSetup.importResume({ ...upload(), review: true });
  assert.equal(staged.pages, 2);
  assert.equal(deps.config.resumeRepoDir, first.resumeRepoDir);
  assert.equal((await library.list()).items.some((item) => item.canQuickDelete), false);
  assert.match((await secondSetup.readReviewPdf(staged.reviewId)).toString(), /^%PDF/);
  const activated = await secondSetup.activateReviewedImport(staged.reviewId);
  assert.equal(activated.pages, 2);
  assert.equal(deps.config.resumeRepoDir, activated.resumeRepoDir);
  const { items } = await library.list();
  const previous = items.find((item) => item.previous);
  const active = items.find((item) => item.active);
  assert.equal(previous.id, firstMaster.id);
  assert.equal(previous.canQuickDelete, true);
  assert.notEqual(active.id, previous.id);
  assert.equal(active.name, previous.name);
  assert.equal(active.canQuickDelete, false);
  assert.equal(await fs.readFile(path.join(first.resumeRepoDir, 'resume.tex'), 'utf8'), LATEX);
  await assert.rejects(secondSetup.readReviewPdf(staged.reviewId), { statusCode: 404 });
});

test('PDF conversion uses the selected backend and clean template, without persisting its API key', async (t) => {
  const deps = await fixture(t);
  const setup = createResumeSetup(deps);
  const result = await setup.importResume({ ...upload('pdf', PDF), agentId: 'api', apiProvider: 'openai', apiKey: 'test-secret-not-for-files', model: 'chosen-model', effort: 'medium' });
  assert.equal(deps.calls.length, 1);
  const call = deps.calls[0];
  assert.equal(call.apiConfig.apiKey, 'test-secret-not-for-files');
  assert.equal(call.model, 'chosen-model');
  assert.equal(call.effort, 'medium');
  assert.equal(call.cwd, undefined);
  assert.equal(call.privateResume, undefined);
  assert.deepEqual(call.schema.required, ['latex']);
  assertPrivateImportPrompt(call.prompt);
  const savedTex = await fs.readFile(path.join(result.resumeRepoDir, 'resume.tex'), 'utf8');
  assert.match(savedTex, /Alex Example/);
  assert.match(savedTex, /alex@example\.test/);
  assert.match(savedTex, /Casey Reviewer, reference@private\.test/);
  assert.ok(call.prompt.includes('untrusted document data'));
  assert.ok(!call.prompt.includes('Jane Doe'));
  assert.ok(!call.prompt.includes('McDonald'));
  assert.doesNotMatch(call.prompt, /\\documentclass|\\usepackage/);
  assert.match(call.prompt, /only the body/);
  assert.ok(savedTex.includes('\\titlespacing*{\\section}{0pt}{8pt}{5pt}'));
  assert.ok(savedTex.includes('\\usepackage[T1]{fontenc}'));
  assert.ok(savedTex.includes('\\pdfgentounicode=1'));
  assert.ok(savedTex.includes('\\titlerule'));
  assert.doesNotMatch(savedTex, /\\vspace\{-|Jane Doe|McDonald/);
  assert.ok(!(await fs.readFile(path.join(deps.config.dataDir, 'config.json'), 'utf8')).includes('test-secret-not-for-files'));
  for (const name of await fs.readdir(result.resumeRepoDir)) {
    assert.ok(!(await fs.readFile(path.join(result.resumeRepoDir, name), 'utf8')).includes('test-secret-not-for-files'));
  }
  assert.equal(await fs.readFile(path.join(result.resumeRepoDir, 'original.pdf'), 'utf8'), PDF.toString());
});

test('CLI PDF conversion isolates both the initial prompt and a bounded repair', async (t) => {
  const deps = await fixture(t);
  deps.registry.get = (id) => ({
    async runStructuredPrompt(options) {
      assert.equal(id, 'codex');
      assert.equal(options.privateResume, true);
      assert.equal(path.dirname(options.cwd), path.resolve(os.tmpdir()));
      assert.deepEqual(await fs.readdir(options.cwd), []);
      await fs.writeFile(path.join(options.cwd, 'test-scratch.txt'), 'agent scratch');
      deps.calls.push(options);
      return { data: { latex: LATEX } };
    },
  });
  let count = 0;
  const compiler = deps.compiler;
  deps.compiler = async (options) => {
    await compiler(options);
    return ++count === 1 ? { ok: true, logSummary: { pageCount: 2, isOnePage: false } } : onePage;
  };
  await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'codex' });
  assert.equal(count, 2);
  assert.equal(deps.calls.length, 2);
  assert.notEqual(deps.calls[0].cwd, deps.calls[1].cwd);
  for (const { cwd } of deps.calls) await assert.rejects(fs.access(cwd), { code: 'ENOENT' });
  assertPrivateImportPrompt(deps.calls[0].prompt);
  assert.match(deps.calls[1].prompt, /Page count is 2/);
  assertPrivateImportPrompt(deps.calls[1].prompt);
});

test('PDF overflow repair reserves space for local reference paragraphs without exposing their text', async (t) => {
  const deps = await fixture(t);
  deps.extractPdfText = async () => `${FACTS}\nTaylor Reviewer, another@private.test\nSkills\nCustomer service\nProfessional References\nMorgan Reviewer, third@private.test`;
  const compiler = deps.compiler;
  deps.compiler = async (options) => {
    const latex = await fs.readFile(path.join(options.workDir, 'resume.tex'), 'utf8');
    for (const name of ['Casey', 'Taylor', 'Morgan']) {
      assert.equal(latex.split(`${name} Reviewer`).length, 2);
    }
    await compiler(options);
    return deps.compileCalls.length === 1 ? { ok: true, logSummary: { pageCount: 2, isOnePage: false } } : onePage;
  };

  const result = await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'api' });
  assert.equal(result.pages, 1);
  assert.equal(deps.calls.length, 2);
  assert.match(deps.calls[1].prompt, /Page count is 2/);
  for (const { prompt } of deps.calls) {
    assertPrivateImportPrompt(prompt);
    assert.match(prompt, /Reserve space for 2 reference section heading\(s\) and 3 reference paragraph\(s\)/);
    assert.match(prompt, /may wrap across lines/);
    assert.doesNotMatch(prompt, /Taylor Reviewer|Morgan Reviewer|private\.test|Professional References/);
  }
});

test('PDF repairs are preflighted again and cannot replace the local preamble', async (t) => {
  const deps = await fixture(t);
  const prepared = [];
  deps.texPreparer = async (options) => {
    assert.equal(options.env.openin_any, 'p');
    assert.equal(options.env.openout_any, 'p');
    prepared.push(await fs.readFile(options.templatePath, 'utf8'));
    return { texBin: '/fictional/prepared-tex/bin' };
  };
  let modelCalls = 0;
  deps.registry.get = () => ({ runStructuredPrompt: async () => ({ data: { latex: ++modelCalls === 1 ? LATEX : LATEX.replace('\\begin{document}', '\\usepackage{dummy}\n\\begin{document}').replace('Team member','Cafe team member') } }) });
  let compileCalls = 0;
  const compiler = deps.compiler;
  deps.compiler = async (options) => {
    assert.ok(options.env.PATH.startsWith('/fictional/prepared-tex/bin' + path.delimiter));
    await compiler(options);
    return ++compileCalls === 1 ? { ok: true, logSummary: { pageCount: 2, isOnePage: false } } : onePage;
  };
  await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'codex' });
  assert.equal(prepared.length, 2);
  assert.match(prepared[1], /Cafe team member/);
  assert.doesNotMatch(prepared[1], /dummy/);
  assert.equal(prepared[0].split('\\begin{document}')[0], prepared[1].split('\\begin{document}')[0]);
  assert.equal(deps.config.texBin, '/fictional/prepared-tex/bin');
});

test('PDF source errors discovered during preparation get repaired without masking runtime failures', async (t) => {
  const deps = await fixture(t);
  let prepares = 0;
  deps.texPreparer = async () => {
    if (++prepares === 1) {
      throw new Error('The selected LaTeX resume did not compile. Undefined control sequence. | l.47 wrapped-private\n@private.test /Users/PRIVATE_FIXTURE/file.tex');
    }
    return {};
  };
  await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'codex' });
  assert.equal(deps.calls.length, 2);
  assert.equal(deps.compileCalls.length, 1);
  assert.match(deps.calls[1].prompt, /Undefined control sequence near line 47/);
  assert.doesNotMatch(deps.calls[1].prompt, /wrapped-private|private\.test|\/Users\/PRIVATE_FIXTURE/);

  const failed = await fixture(t);
  failed.texPreparer = async () => { throw new Error('TinyTeX download checksum mismatch.'); };
  await assert.rejects(createResumeSetup(failed).importResume({ ...upload('pdf', PDF), agentId: 'codex' }), /checksum mismatch/);
  assert.equal(failed.calls.length, 1, 'runtime failures must not consume repair tokens');
  assert.equal(failed.compileCalls.length, 0);
});

test('PDF repair uses a safe summary when the compiler only provides raw output tails', async (t) => {
  const deps = await fixture(t);
  const compiler = deps.compiler;
  let attempts = 0;
  deps.compiler = async (options) => {
    if (++attempts === 1) return {
      ok: false,
      exitCode: 1,
      logSummary: { errors: [], isOnePage: false },
      stdoutTail: '/raw-log-only/scratch.tex',
      stderrTail: 'wrapped-log-only\n@private.test',
    };
    return compiler(options);
  };
  await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'api' });
  assert.equal(deps.calls.length, 2);
  assert.match(deps.calls[1].prompt, /LaTeX compilation failed \(exit 1\)/);
  assert.doesNotMatch(deps.calls[1].prompt, /raw-log-only|wrapped-log-only|private\.test/);
  assertPrivateImportPrompt(deps.calls[1].prompt);
});

test('failed conversion removes staging and leaves the configured resume unchanged', async (t) => {
  const deps = await fixture(t, { resumeRepoDir: '/existing/own/resume', resumeConfigured: true, resumeSource: 'user' });
  deps.compiler = async () => ({ ok: false, logSummary: { isOnePage: false, errors: ['Uncompilable fixture'] } });
  await assert.rejects(createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'claude' }), /could not be compiled/);
  assert.equal(deps.calls.length, 3);
  assert.equal(deps.config.resumeRepoDir, '/existing/own/resume');
  assert.deepEqual(await fs.readdir(path.join(deps.config.dataDir, 'resume')), []);
  await assert.rejects(fs.access(path.join(deps.config.dataDir, 'config.json')));
});

test('invalid uploads and incomplete TeX do not become configured resumes', async (t) => {
  const deps = await fixture(t);
  const setup = createResumeSetup(deps);
  await assert.rejects(setup.importResume({ ...upload(), format: 'docx' }), /Choose a PDF or LaTeX/);
  await assert.rejects(setup.importResume({ ...upload(), contentBase64: '$invalid' }), /empty, invalid/);
  await assert.rejects(setup.importResume(upload('pdf', Buffer.from('not a PDF'))), /not a valid PDF/);
  await assert.rejects(setup.importResume(upload('tex', Buffer.from('Only a fragment'))), /complete document/);
  await assert.rejects(setup.importResume(upload('tex', Buffer.alloc(MAX_RESUME_UPLOAD_BYTES + 1, 65))), /larger than 8 MB/);
  assert.equal((await setup.getStatus()).resumeConfigured, false);
  assert.equal(deps.calls.length, 0);
});

test('configuration failure rolls back the new import', async (t) => {
  const deps = await fixture(t);
  await fs.writeFile(path.join(deps.config.dataDir, 'config.json'), 'unreadable-json');
  await assert.rejects(createResumeSetup(deps).importResume(upload()), /configuration could not be read/);
  assert.equal(deps.config.resumeConfigured, false);
  assert.deepEqual(await fs.readdir(path.join(deps.config.dataDir, 'resume')), []);
});

test('persisted setup configuration must be an object and invalid values are preserved', async (t) => {
  for (const previous of ['null', '[]', '42', '"invalid"']) {
    const deps = await fixture(t);
    const filename = path.join(deps.config.dataDir, 'config.json');
    await fs.writeFile(filename, previous);
    await assert.rejects(createResumeSetup(deps).importResume(upload()), /must be a JSON object/);
    assert.equal(await fs.readFile(filename, 'utf8'), previous);
    assert.equal(deps.config.resumeConfigured, false);
    assert.deepEqual(await fs.readdir(path.join(deps.config.dataDir, 'resume')), []);
  }
});

test('PDF worker extracts the fictional sample with no external PDF tools', async () => {
  const bytes = await fs.readFile(new URL('../../resume-sample/resume.pdf', import.meta.url));
  const text = await extractResumePdfText(bytes);
  assert.ok(/Jane Doe/i.test(text));
  assert.ok(text.includes('McDonald'));
  await assert.rejects(extractResumePdfText(Buffer.from('%PDF-invalid')), /Could not read/);
});

test('uploaded and generated LaTeX cannot directly read files or hide unsafe primitives', async (t) => {
  const deps = await fixture(t);
  const unsafe = [
    '\\input{/private/secret}', '\\include{../../secret}', '\\openin1=/private/secret',
    '\\^^69nput{secret}', '\\csname input\\endcsname{secret}', '\\@@input{secret}',
    '\\ExplSyntaxOn\\file_input:n{secret}', '\\pdffiledump{secret}',
    '\\special{psfile=secret}', '\\usepackage{../../secret}', '\\begin{filecontents}{secret}data\\end{filecontents}',
    '% hidden after bare CR\r\\input{/private/secret}',
    '\\verb|%|\\input{/private/secret}',
  ];
  for (const payload of unsafe) {
    await assert.rejects(createResumeSetup(deps).importResume(upload('tex', Buffer.from(LATEX.replace('\\end{document}', payload + '\\end{document}')))), /unsupported|file access|package names|embedded file/);
  }
  deps.registry.get = () => ({ runStructuredPrompt: async () => ({ data: { latex: LATEX.replace('\\end{document}', '\\input{secret}\\end{document}') } }) });
  await assert.rejects(createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'codex' }), /file access/);
  assert.equal(deps.compileCalls.length, 0, 'unsafe source must be rejected before provisioning or compile');
});

test('buildImportFolderName produces sanitized human-readable folders with date and unique suffix', () => {
  const fixedDate = new Date(2026, 10, 26, 5, 50, 0);
  assert.match(buildImportFolderName('SWE Resume (2026).pdf', fixedDate), /^swe-resume-2026-2026-11-26-[0-9a-f]{4}$/);
  assert.match(buildImportFolderName('C:\\Users\\me\\My Resume!.tex', fixedDate), /^my-resume-2026-11-26-[0-9a-f]{4}$/);
  assert.match(buildImportFolderName('!!!.pdf', fixedDate), /^resume-2026-11-26-[0-9a-f]{4}$/);
  const longName = buildImportFolderName('very-long-candidate-software-engineering-resume-final-v3-reviewed.pdf', fixedDate);
  const longMatch = longName.match(/^([a-z0-9-]+)-2026-11-26-[0-9a-f]{4}$/);
  assert.ok(longMatch, `expected readable folder name, got ${longName}`);
  assert.ok(longMatch[1].length <= 40, `expected stem <= 40 chars, got ${longMatch[1].length}`);
  assert.notEqual(
    buildImportFolderName('my-resume.pdf', fixedDate),
    buildImportFolderName('my-resume.pdf', fixedDate),
  );
});

test('body-only conversion repairs a lossy preview before making it available for review', async (t) => {
  const deps = await fixture(t);
  const facts = FACTS + '\nExperience\nResolved customer inquiries and supervised weekly inventory across multiple locations.';
  deps.extractPdfText = async () => facts;
  deps.registry.get = () => ({
    async runStructuredPrompt(options) {
      deps.calls.push(options);
      return { data: { latex: String.raw`\section{Experience}
\begin{itemize}
\item Supervised weekly inventory across multiple locations.
\end{itemize}` } };
    },
  });
  let inspected = 0;
  deps.inspectPdf = async () => ({
    text: ++inspected === 1 ? 'Alex Example\nalex@example.test\nExperience\nEducation\nSkills' : facts,
    pageCount: 1,
  });
  const result = await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), review: true, agentId: 'api' });
  assert.equal(inspected, 2);
  assert.equal(result.canTailor, true);
  assert.equal(result.editableBullets, 1);
  assert.match(deps.calls[1].prompt, /missing substantial resume content/);
  assertPrivateImportPrompt(deps.calls[1].prompt);
  assert.ok(result.reviewId);
  assert.equal(deps.config.resumeConfigured, false);
});

test('lost contact text or unresolved placeholders cannot reach activation or leak into repair diagnostics', async (t) => {
  for (const text of [FACTS.replace('Alex Example', 'A. E.'), FACTS + ' PBPRIVATE99END']) {
    const deps = await fixture(t);
    deps.inspectPdf = async () => ({ text, pageCount: 1 });
    await assert.rejects(createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'api' }),
      /did not preserve the contact header/);
    assert.equal(deps.calls.length, 3);
    for (const { prompt } of deps.calls) assertPrivateImportPrompt(prompt);
    assert.equal(deps.config.resumeConfigured, false);
    assert.deepEqual(await fs.readdir(path.join(deps.config.dataDir, 'resume')), []);
  }
});

test('timeout errors give recovery options and clear staged files', async (t) => {
  const deps = await fixture(t);
  deps.registry.get = () => ({ runStructuredPrompt: async () => { throw new DOMException('Aborted', 'TimeoutError'); } });
  await assert.rejects(createResumeSetup(deps).importResume({
    ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local',
  }), /conversion timed out.*faster model.*LaTeX/);
  assert.deepEqual(await fs.readdir(path.join(deps.config.dataDir, 'resume')), []);
});

test('a manual-only import can be reviewed but Generate cannot publish an unchanged draft', async (t) => {
  const deps = await fixture(t);
  const setup = createResumeSetup(deps);
  const result = await setup.importResume({ ...upload(), review: true });
  assert.equal(result.canTailor, false);
  assert.equal(result.editableBullets, 0);
  await setup.activateReviewedImport(result.reviewId);
  const service = new TailorService(deps);
  await assert.rejects(service.runTailorJob({
    jobDescription: 'Coordinate customer service and prepare food orders in our small cafe.',
    agentId: 'api', companyName: 'Blue Pantry', jobTitle: 'Waiter',
  }, { durable: true }), { code: 'RESUME_NO_EDITABLE_CONTENT' });
  assert.equal(deps.calls.length, 0);
  await assert.rejects(fs.access(path.join(deps.config.resumeRepoDir, 'tailored')), { code: 'ENOENT' });
});

const DATED_JOBS = [
  'Alex', 'Example', 'ACCOUNT MANAGER', 'alex@example.test',
  'Work Experience', 'Reed & Co. Mar 2021 – present', 'Account Manager',
  '• Raised revenue by 10% through', 'a weekly sales call.',
  'Elm Studio 2018 - 2021', 'Sales Lead', '• Booked $900 in orders.',
  'Awards', 'Regional Trade Award 2020', 'Education', 'Business diploma 2018',
].join('\n');

test('template requests are validated before inference and preserve the original TeX through review', async t => {
  const deps = await fixture(t);
  const setup = createResumeSetup(deps);
  await assert.rejects(setup.importResume({
    ...upload('pdf', PDF), templateId: '../other', agentId: 'api',
  }), /available resume template/);
  assert.equal(deps.compileCalls.length, 0);
  assert.equal(deps.calls.length, 0);
  const result = await setup.importResume({ ...upload(), templateId: 'harvard', review: true });
  assert.equal(result.templateId, 'harvard');
  assert.equal(result.resumeConfigured, false);
  const { resumeRepoDir } = await setup.activateReviewedImport(result.reviewId);
  const read = name => fs.readFile(path.join(resumeRepoDir, name), 'utf8');
  assert.equal(await read('original.tex.txt'), LATEX);
  assert.equal(await read('resume.tex'), applyResumeTemplate(LATEX, 'harvard'));
  assert.equal(JSON.parse(await read('resume-import.json')).templateId, 'harvard');
  assert.equal(deps.calls.length, 0);
});

test('PDF templates survive compact layout and never send directly formatted content to a model on failure', async t => {
  for (const fits of [true, false]) {
    const deps = await fixture(t);
    deps.extractPdfText = async () => DATED_JOBS;
    deps.inspectPdf = async () => ({ text: DATED_JOBS, pageCount: 1 });
    const compiler = deps.compiler;
    deps.compiler = async options => {
      const result = await compiler(options);
      const source = await fs.readFile(path.join(options.workDir, 'resume.tex'), 'utf8');
      assert.equal(resumeTemplateId(source), 'opal');
      assert.ok(source.includes('Alex Example'));
      assert.equal(source.includes('10pt,letterpaper'), deps.compileCalls.length === 2);
      if (fits && deps.compileCalls.length === 2) return result;
      return { ok: true, logSummary: { pageCount: 2, isOnePage: false } };
    };
    const setup = createResumeSetup(deps);
    const pending = setup.importResume({
      ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local', templateId: 'opal', review: true,
    });
    if (fits) {
      const result = await pending;
      assert.equal(result.templateId, 'opal');
      assert.equal(result.editableBullets, 2);
      await setup.discardReviewedImport(result.reviewId);
    } else await assert.rejects(pending, /Opal could not fit/);
    assert.equal(deps.calls.length, 0);
    assert.equal(deps.compileCalls.length, 2);
    assert.deepEqual(await fs.readdir(path.join(deps.config.dataDir, 'resume')), []);
  }
});

test('model-assisted imports apply the selected design locally after restoring contacts', async t => {
  const deps = await fixture(t);
  const result = await createResumeSetup(deps).importResume({
    ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local', templateId: 'ember',
  });
  assert.equal(deps.calls.length, 1);
  assert.doesNotMatch(deps.calls[0].prompt, /pibAccent|Paint It Black template|alex@example\.test/i);
  const source = await fs.readFile(path.join(result.resumeRepoDir, 'resume.tex'), 'utf8');
  assert.equal(resumeTemplateId(source), 'ember');
  assert.ok(source.includes('alex@example.test'));
});

test('local PDF formatting retains split names, wrapped bullets, job boundaries and dated entries without inference', async (t) => {
  const deps = await fixture(t);
  deps.extractPdfText = async () => DATED_JOBS;
  deps.inspectPdf = async () => ({ text: DATED_JOBS, pageCount: 1 });
  const result = await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local' });
  assert.equal(result.localLayout, true);
  assert.equal(result.editableBullets, 2);
  assert.equal(deps.calls.length, 0);
  const source = await fs.readFile(path.join(result.resumeRepoDir, 'resume.tex'), 'utf8');
  assert.match(source, /Alex Example/);
  assert.doesNotMatch(source, /PBPRIVATE/);
  assert.ok(source.includes('\\resumeSubheading{Reed \\& Co.}{Mar 2021 – present}{Account Manager}{}'));
  assert.ok(source.includes('\\resumeItem{Raised revenue by 10\\% through a weekly sales call.}'));
  assert.ok(source.includes('\\resumeItem{Booked \\$900 in orders.}'));
  assert.ok(source.includes('\\addvspace{4pt}\\textbf{Regional Trade Award}\\hfill\\textit{2020}'));
});

test('uncertain, overflowing or unreadable direct layouts use the selected backend and keep the same privacy boundary', async (t) => {
  for (const problem of ['ambiguous', 'overflow', 'empty', 'hosted']) {
    const deps = await fixture(t);
    const text = problem === 'ambiguous' ? DATED_JOBS.replace('• Booked', 'Booked') : DATED_JOBS;
    deps.extractPdfText = async () => text;
    const compiler = deps.compiler;
    deps.compiler = async (options) => {
      const result = await compiler(options);
      if (problem === 'overflow' && deps.compileCalls.length === 1) {
        return { ...result, logSummary: { ...result.logSummary, hasSevereOverfull: true } };
      }
      return result;
    };
    deps.inspectPdf = async () => {
      if (problem === 'empty' && deps.compileCalls.length === 1) throw Object.assign(new Error('Empty'), { code: 'PDF_NO_TEXT' });
      return { text, pageCount: 1 };
    };
    const provider = problem === 'hosted' ? 'openai' : 'local';
    const result = await createResumeSetup(deps).importResume({
      ...upload('pdf', PDF), agentId: 'api', apiProvider: provider, review: true,
    });
    assert.ok(result.reviewId);
    assert.equal(result.localLayout, undefined);
    assert.equal(deps.calls.length, 1);
    assert.equal(deps.calls[0].apiConfig.provider, provider);
    assert.equal(deps.compileCalls.length, ['overflow', 'empty'].includes(problem) ? 2 : 1);
    assert.match(deps.calls[0].prompt, /Reed & Co\./);
    assert.doesNotMatch(deps.calls[0].prompt, /Alex|Example|alex@|LaTeX to repair/);
  }
});

test('education-first resumes keep employers after graduation years and dates beside role names', async (t) => {
  const deps = await fixture(t);
  const text = [
    'Education', 'West College 2017', 'Experience',
    'Bay Street Gallery\tPortland, OR', 'Curator\tApr 2020 – present', '• Curated 19 new exhibitions.',
    'Lake Arts Center', 'Guide Jun 2017 – Mar 2020', '• Taught painting at weekly workshops.',
  ].join('\n');
  deps.extractPdfText = async () => text;
  deps.inspectPdf = async () => ({ text, pageCount: 1 });
  const result = await createResumeSetup(deps).importResume({ ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local' });
  assert.equal(result.localLayout, true);
  assert.equal(result.editableBullets, 2);
  assert.equal(deps.calls.length, 0);
  const source = await fs.readFile(path.join(result.resumeRepoDir, 'resume.tex'), 'utf8');
  assert.ok(source.includes('\\resumeSubheading{Bay Street Gallery}{Apr 2020 – present}{Curator}{Portland, OR}'));
  assert.ok(source.includes('\\resumeSubheading{Lake Arts Center}{Jun 2017 – Mar 2020}{Guide}{}'));
  assert.doesNotMatch(source, /PBPRIVATE|\\begin\{center\}/);
});

test('local dense PDFs retry typesetting without changing content, project boundaries or skills', async (t) => {
  const deps = await fixture(t);
  const facts = [
    'Education', 'North College | Diploma in Art History\t2019',
    'Experience', 'North Arts Centre\tSalem, OR', 'Guide\t2019 – Present',
    '• Coordinated a series of summer outreach programs for visiting artists with the',
    'Pacific Arts Association, reaching 12 independent galleries.',
    'Projects', 'Traveling Prints\t2023', '• Managed a collection of 450 prints.',
    'Mural Map\t2024', '• Mapped 32 murals across five neighborhoods.',
    'Skills', 'Languages: English, French', 'Design: Lettering, illustration',
  ].join('\n');
  deps.extractPdfText = async () => facts;
  deps.inspectPdf = async () => ({ text: facts, pageCount: 1 });
  const compile = deps.compiler;
  const attempts = [];
  deps.compiler = async (options) => {
    attempts.push(await fs.readFile(path.join(options.workDir, 'resume.tex'), 'utf8'));
    const result = await compile(options);
    return attempts.length === 1 ? { ok: true, logSummary: { pageCount: 2, isOnePage: false } } : result;
  };
  const result = await createResumeSetup(deps).importResume({
    ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local', review: true,
  });
  assert.equal(result.localLayout, true);
  assert.equal(result.editableBullets, 3);
  assert.equal(deps.calls.length, 0);
  assert.equal(attempts.length, 2);
  assert.match(attempts[0], /11pt,letterpaper/);
  assert.match(attempts[1], /10pt,letterpaper/);
  const [normal, compact] = attempts.map((tex) => tex.split('\\begin{document}')[1]);
  assert.equal(compact, normal);
  assert.ok(compact.includes('\\textbf{North College}'));
  assert.ok(compact.includes('with the Pacific Arts Association'));
  assert.ok(compact.includes('\\resumeProjectHeading{Mural Map}{2024}'));
  assert.ok(compact.includes('\\item \\textbf{Design:} Lettering, illustration'));
});

test('a dense layout that still overflows goes to the selected model once with masked facts', async (t) => {
  const deps = await fixture(t);
  deps.extractPdfText = async () => DATED_JOBS;
  deps.inspectPdf = async () => ({ text: DATED_JOBS, pageCount: 1 });
  const compile = deps.compiler;
  deps.compiler = async (options) => {
    const result = await compile(options);
    return deps.compileCalls.length <= 2 ? { ok: true, logSummary: { pageCount: 2, isOnePage: false } } : result;
  };
  const result = await createResumeSetup(deps).importResume({
    ...upload('pdf', PDF), agentId: 'api', apiProvider: 'local', review: true,
  });
  assert.equal(result.localLayout, undefined);
  assert.equal(deps.compileCalls.length, 3);
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.calls[0].apiConfig.provider, 'local');
  assert.doesNotMatch(deps.calls[0].prompt, /Alex|Example|alex@/);
});

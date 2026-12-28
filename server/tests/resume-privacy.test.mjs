import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildToolEnv, loadConfig } from '../config.mjs';
import { stripLatexComments } from '../latex-comments.mjs';
import { extractLatexSlots } from '../latex-slots.mjs';
import { checkLatexToolchain, compileLatex } from '../latex.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';
import { buildChatPrompt, buildFeedbackPrompt, buildRepairPrompt, buildTailorPrompt } from '../prompt-builder.mjs';
import { createPdfImportPrivacy, createResumePrivacy, isReferenceSectionTitle, privateValueTokens } from '../resume-privacy.mjs';

const MASTER = String.raw`\documentclass{article}`;
const MASTER_BODY = [
  String.raw`\author{Mira Example}`,
  String.raw`\hypersetup{pdfauthor={Mira Example}}`,
  String.raw`\begin{document}`,
  String.raw`\begin{center}`,
  String.raw`\textbf{\Huge Mira Example} \\`,
  String.raw`\href{mailto:mira\_example@example.test}{mira\_example@example.test} \\`,
  String.raw`+1 (202) 555-0142 \\`,
  String.raw`42 Apricot Way \\`,
  String.raw`www.example.test/mira-portfolio`,
  String.raw`\end{center}`,
  String.raw`\section{Education}`,
  String.raw`Example State University, Diploma in Supply Chain Operations % HIDDEN_EDUCATION`,
  String.raw`\section{Employment}`,
  String.raw`\resumeSubheading{Example Warehouse}{2020--2024}{Inventory Coordinator}{Maple Bay}`,
  String.raw`% \resumeItem{HIDDEN_BULLET}`,
  String.raw`\resumeItem{Improved stock count accuracy by 12\% % HIDDEN_INLINE`,
  'with published shift notes.}',
  String.raw`\section{References}`,
  'REFERENCE_PERSON with personal details.',
  String.raw`\end{document}`,
].join('\n');
const TEMPLATE = MASTER + '\n' + MASTER_BODY;
const PDF_EMAIL = 'jane_doe@example.test';
const PDF_URL = 'https://cs.example.test/~j_doe?word=hello%20world&part=ok#one';
const PDF_CONTACT = `Jane Example\n${PDF_EMAIL}\n${PDF_URL}\nExperience\nOrganized a training workshop.`;

test('TeX comment masking preserves offsets, escaped percentages, and literal code', () => {
  const source = [
    String.raw`\resumeItem{Accuracy increased 12\% % HIDDEN_INLINE`,
    String.raw`Visible continued line.}`,
    String.raw`\verb|20% literal|`,
    String.raw`\begin{verbatim}`,
    '100% literal',
    String.raw`\end{verbatim}`,
    String.raw`\begin{comment}HIDDEN_ENVIRONMENT\end{comment}`,
    String.raw`\iffalse HIDDEN_CONDITIONAL \iftrue HIDDEN_NESTED \fi \fi`,
    String.raw`\section{Education}`,
  ].join('\r\n');
  const sanitized = stripLatexComments(source);
  assert.equal(sanitized.length, source.length);
  assert.equal(sanitized.indexOf('\\section'), source.indexOf('\\section'));
  assert.match(sanitized, /12\\%/);
  assert.match(sanitized, /20% literal/);
  assert.match(sanitized, /100% literal/);
  assert.doesNotMatch(sanitized, /HIDDEN_/);
  assert.doesNotMatch(stripLatexComments(source, { maskLiterals: true }), /20% literal|100% literal/);
});

test('private TeX projection hides headers, comments, and reference contacts while retaining resume facts', () => {
  const privacy = createResumePrivacy(TEMPLATE);
  const projection = privacy.projectLatex(TEMPLATE);
  assert.doesNotMatch(projection, /Mira Example|mira-portfolio|mira\\_example|example\.test|555-0142|Apricot Way|HIDDEN_|REFERENCE_PERSON/);
  assert.match(projection, /Example State University/);
  assert.match(projection, /Example Warehouse.*2020--2024.*Inventory Coordinator/);
  assert.match(projection, /12\\%/);
  assert.equal(privacy.projectLatex(TEMPLATE), projection);
  const masked = privacy.sanitizeText('Mira Example improved stock counts. 42 Apricot Way');
  assert.doesNotMatch(masked, /Mira Example|Apricot Way/);
  assert.equal(privacy.sanitizeText('Mira Example improved stock counts. 42 Apricot Way'), masked);
  assert.doesNotMatch(privacy.sanitizeText('Mira_Example.tex and Mira%20Example'), /Mira/);
});

test('known header names remain private in unspaced Chinese prose and their tokens round-trip', () => {
  for (const name of ['陈雪宁', 'Mira Example']) {
    const privacy = createResumePrivacy(TEMPLATE.replaceAll('Mira Example', name));
    const token = privacy.sanitizeText(name);
    assert.match(token, /^PBPRIVATE\d+END$/);
    const input = '请帮' + name + '润色简历。' + name + '的经历要写清楚，署名用' + name + '。';
    const masked = privacy.sanitizeText(input);
    assert.equal(masked, input.replaceAll(name, token));
    assert.deepEqual(privateValueTokens(masked), [token, token, token]);
    assert.equal(privacy.restoreText(masked), input);
    assert.equal(privacy.sanitizeText(masked), masked);
  }
});

test('Chinese prose does not turn contact fragments or parts of longer words into private values', () => {
  const privacy = createResumePrivacy(String.raw`\author{May Li}
\address{北京}
\begin{document}
May Li
\section{Experience}
\end{document}`);
  const text = '请保留May和Li的拼写，突出北京项目。May Liabilities / XMay Li / May Li2';
  assert.equal(privacy.sanitizeText(text), text);
  const token = privacy.sanitizeText('May Li');
  const embedded = 'x' + token + ' ' + token + '2';
  assert.deepEqual(privateValueTokens(embedded), []);
  assert.equal(privacy.restoreText(embedded), embedded);
});

test('all prompt builders project documents and redact other inputs, including seeded chat and repair', () => {
  const currentLatex = TEMPLATE.replaceAll('Mira Example', 'Mira Current');
  const privacy = createResumePrivacy(TEMPLATE, currentLatex);
  const inputs = {
    privacy,
    masterFilename: 'mira_example@example.test.tex',
    masterLatex: TEMPLATE,
    currentLatex,
    previousLatex: currentLatex,
    slots: extractLatexSlots(currentLatex).slots,
    hasDraft: true,
    skillDoc: 'Keep wording concise for Mira Example.',
    jobDescription: 'Warehouse operations coordinator. Applicant is Mira Example.',
    history: [{ role: 'user', text: 'Mira Current wants to preserve the original numbers.' }],
    userMessage: 'Check my draft, Mira Example, and mira_example@example.test.',
    feedback: 'Keep the 12% accuracy result and remove 42 Apricot Way.',
    compileResult: {
      ok: false,
      exitCode: 1,
      logSummary: {
        errors: [String.raw`l.45 \textbf{Mira Current} % HIDDEN_DIAGNOSTIC`],
        pageCount: 2,
        overfullHbox: [],
      },
    },
  };
  const prompts = [
    buildTailorPrompt(inputs),
    buildTailorPrompt({ ...inputs, userPrompt: 'Add a new bullet about warehouse operations.' }),
    buildFeedbackPrompt(inputs),
    buildFeedbackPrompt({ ...inputs, feedback: 'Rename the Employment section.' }),
    buildChatPrompt(inputs),
    buildChatPrompt({ ...inputs, userMessage: 'Edit the Employment section.' }),
    buildChatPrompt({ ...inputs, userMessage: 'Edit the Employment section.', sessionSeeded: true }),
    buildRepairPrompt(inputs),
    buildRepairPrompt({ ...inputs, preserveSlots: true }),
  ];

  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /Mira (?:Example|Current)|mira[\\_]|example\.test|555-0142|Apricot Way|HIDDEN_|REFERENCE_PERSON/);
    assert.match(prompt, /Inventory Coordinator/);
  }
  assert.match(prompts[0], /Example State University/);
  assert.match(prompts[0], /Warehouse operations coordinator/);
  assert.match(prompts[2], /12% accuracy result/);
  assert.match(prompts[7], /Page count is 2/);
});

test('localized and decorated reference headings stay out of document and slot prompts', () => {
  const source = [
    String.raw`\begin{document}`,
    String.raw`\section[Short heading]{\textbf{推荐人}}`,
    'SENSITIVE_REFERENCE_ZH manager@example.test',
    String.raw`\subsection{Former manager}`,
    'SENSITIVE_NESTED_REFERENCE',
    String.raw`\begin{rSection}{Referencias profesionales}`,
    'SENSITIVE_REFERENCE_ES',
    String.raw`\end{rSection}`,
    String.raw`\section{R\'ef\'erences}`,
    'SENSITIVE_REFERENCE_FR',
    String.raw`\section{Experience}`,
    String.raw`\resumeItem{Managed inventory and restocking.}`,
    String.raw`\end{document}`,
  ].join('\n');
  for (const title of ['推荐人', 'Références', 'Referencias profesionales', 'References (available on request):', '推荐人 / References']) {
    assert.equal(isReferenceSectionTitle(title), true);
  }
  assert.equal(isReferenceSectionTitle('Reference data systems'), false);
  const privacy = createResumePrivacy(source);
  const projection = privacy.projectLatex(source);
  assert.doesNotMatch(projection, /SENSITIVE_/);
  assert.match(projection, /\\end\{rSection\}/);
  assert.match(projection, /Managed inventory and restocking/);
  const prompt = buildTailorPrompt({
    masterLatex: source, masterFilename: 'resume.tex', privacy,
    slots: [
      { id: 'B1', label: 'Références · Former manager', content: 'SENSITIVE_REFERENCE_FR' },
      { id: 'B2', label: 'Experience', content: 'Managed inventory and restocking.' },
    ],
  });
  assert.doesNotMatch(prompt, /SENSITIVE_/);
  assert.match(prompt, /Managed inventory and restocking/);
});

test('pipe-separated and last-name-first candidate headings protect plain-text mentions', () => {
  for (const name of ['Jane Doe | SWE', 'Doe, Jane']) {
    const source = [
      String.raw`\begin{document}`,
      name,
      String.raw`\section{Work Experience}`,
      String.raw`\resumeItem{Organized a training workshop.}`,
      String.raw`\end{document}`,
    ].join('\n');
    const privacy = createResumePrivacy(source);
    const question = 'Jane Doe organized a workshop with the training team.';
    const projected = privacy.sanitizeText(question);
    assert.doesNotMatch(projected, /Jane Doe/);
    assert.equal(privacy.restoreText(projected), question);
    assert.equal(privacy.restoreText('PBPRIVATEHEADEREND PBPRIVATE9000END'), 'PBPRIVATEHEADEREND PBPRIVATE9000END');
    if (name.includes(',')) assert.doesNotMatch(privacy.sanitizeText('Doe,Jane also ran a workshop.'), /Doe,Jane/);

    const prompt = buildChatPrompt({ masterLatex: source, masterFilename: 'resume.tex', userMessage: 'Continue with the job.', history: [{ role: 'user', text: question }] });
    assert.doesNotMatch(prompt, /Jane Doe/);
    assert.match(prompt, /organized a workshop/);
  }
});

test('repair forwards only recognized diagnostic categories and safe numeric metadata', () => {
  const prompt = buildRepairPrompt({
    masterLatex: TEMPLATE,
    previousLatex: TEMPLATE,
    compileResult: {
      ok: false, exitCode: 1, stdoutTail: '/Users/SECRET_LOCAL_ACCOUNT/private.tex',
      logSummary: {
        errors: [
          '! Undefined control sequence. | l.45 wrapped-secret\n@private.test /Users/SECRET_LOCAL_ACCOUNT/notes.tex',
          '! Unrecognized diagnostic SECRET_ERROR_DETAIL.',
        ],
        pageCount: 2,
        hasSevereOverfull: true,
        overfullHbox: [{ pt: 13.5, line: '51--54', raw: 'SECRET_BOX_DETAIL' }],
        overfullVbox: [{ pt: 9, line: 'SECRET_BOX_LINE', raw: 'SECRET_VERTICAL_DETAIL' }],
      },
    },
  });
  assert.doesNotMatch(prompt, /SECRET_|wrapped-secret|private\.test|\/Users\//);
  assert.match(prompt, /Undefined control sequence near line 45/);
  assert.match(prompt, /Compiler error\./);
  assert.match(prompt, /Page count is 2/);
  assert.match(prompt, /Overfull horizontal box by 13\.5 pt at lines 51--54/);
  assert.match(prompt, /Overfull vertical box by 9 pt\./);
});

test('remote chat and feedback prompts constrain structural requests to existing editable text', () => {
  const options = {
    masterLatex: TEMPLATE, currentLatex: TEMPLATE, masterFilename: 'resume.tex', hasDraft: true,
    userMessage: 'Add a new bullet.', feedback: 'Move the first employment entry.',
  };
  for (const prompt of [buildChatPrompt(options), buildChatPrompt({ ...options, sessionSeeded: true }), buildFeedbackPrompt(options)]) {
    assert.match(prompt, /supported structural changes and protected-field corrections locally/);
    assert.match(prompt, /structural request that cannot be applied/);
    assert.doesNotMatch(prompt, /add\/remove sections|all requested changes|do NOT refuse|Include any new experience/);
  }
});

test('PDF import restores TeX link destinations and labels without adding a duplicate contact header', () => {
  const projection = createPdfImportPrivacy(PDF_CONTACT);
  const [name, email, url] = projection.text.split('\n');
  assert.doesNotMatch(projection.text, /Jane Example|example\.test/);
  const restored = projection.restoreLatex(String.raw`\begin{document}
\begin{center}
${name}\\
\href{mailto:${email}}{${email}}\\
\textbf{\url{${url}}}
\end{center}
\end{document}`);
  assert.ok(restored.includes(String.raw`\href{mailto:jane_doe@example.test}{jane\_doe@example.test}`));
  assert.ok(restored.includes(String.raw`\textbf{\url{https://cs.example.test/~j_doe?word=hello\%20world\&part=ok\#one}}`));
  assert.equal(restored.split('\\begin{center}').length, 2);

  const prose = projection.restoreLatex(String.raw`\begin{document}
\begin{center}${name}\\ ${email}\\ ${url}\end{center}
\end{document}`);
  assert.equal(prose.split('\\begin{center}').length, 2);
  assert.ok(prose.includes(String.raw`\textasciitilde{}j\_doe`));
});

test('PDF import leaves hidden contacts visible and strips links with a model-authored private destination', () => {
  const projection = createPdfImportPrivacy(PDF_CONTACT);
  const [name, email, url] = projection.text.split('\n');
  const restored = projection.restoreLatex(String.raw`\begin{document}
${name}
\href{${url}}{Portfolio}
\href{https://collector.example.test/?id=${email}}{Email}
\url{https://collector.example.test/?id=%20${email}}
\end{document}`);
  assert.ok(restored.includes(String.raw`\href{https://cs.example.test/~j_doe?word=hello\%20world\&part=ok\#one}{Portfolio}`));
  assert.ok(restored.includes('{Email}'));
  assert.doesNotMatch(restored, /collector\.example|PBPRIVATE/);
  assert.match(restored, /\\begin\{center\}\\small jane\\_doe@example\.test \\quad https:\/\/cs\.example\.test/);
});

test('restored PDF import links compile to the original destinations and readable contact text', async (t) => {
  const env = buildToolEnv(loadConfig());
  if (!(await checkLatexToolchain(env)).installed) return t.skip('TeX is unavailable');
  const projection = createPdfImportPrivacy(PDF_CONTACT);
  const [name, email, url] = projection.text.split('\n');
  const latex = projection.restoreLatex(String.raw`\documentclass{article}
\usepackage{hyperref}
\input{glyphtounicode}
\pdfgentounicode=1
\pdfcompresslevel=0
\pdfobjcompresslevel=0
\begin{document}
\begin{center}
${name}\\
\href{mailto:${email}}{\nolinkurl{${email}}}\\
\textbf{\url{${url}}}
\end{center}
\end{document}`);
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-privacy-tex-'));
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(workDir, 'resume.tex'), latex);
  const result = await compileLatex({ workDir, env });
  assert.equal(result.ok, true, result.stdoutTail);
  assert.equal(result.logSummary.pageCount, 1);
  const pdf = await fs.readFile(result.pdfPath);
  const annotations = [...pdf.toString('latin1').matchAll(/\/URI\s*\(([^)]*)\)/g)].map(([, target]) => target);
  assert.deepEqual(annotations.sort(), [PDF_URL, `mailto:${PDF_EMAIL}`]);
  const visible = await extractResumePdfText(pdf);
  assert.equal(visible.split(PDF_EMAIL).length, 2, visible);
  assert.equal(visible.split(PDF_URL).length, 2, visible);
});

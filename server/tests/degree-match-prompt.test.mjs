import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDegreeMatchPrompt } from '../prompt-builder.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { TailorService } from '../tailor-service.mjs';

const SIDEBAR = String.raw`\documentclass{article}
\newcommand{\band}[1]{\par\addvspace{5pt}\MakeUppercase{#1}\par}
\begin{document}
\begin{minipage}[t]{.3\textwidth}
\band{Contact}
guide@example.test
\band{Training}
\textbf{MA, Museum Studies}\par
Valley University\par
2018\par
\textbf{BA, History}\par
Wood College\par
2016\par
\band{References}
\textbf{PhD, Museum Studies}\par
Private Referee
\end{minipage}
\begin{minipage}[t]{.65\textwidth}
\band{Experience}
\begin{itemize}
\item Led field trips and hands-on exhibits.
\end{itemize}
\end{minipage}
\end{document}`;

test('structured generation sees relevant sidebar degrees only as read-only evidence', async (t) => {
  const resumeRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'degree-match-'));
  t.after(() => fs.rm(resumeRepoDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(resumeRepoDir, 'resume.tex'), SIDEBAR);
  const captured = new Error('Stop after prompt capture');
  let prompt;
  const agent = { id: 'api', async runUnifiedTurn(request) {
    prompt = request.prompt;
    throw captured;
  } };
  const service = new TailorService({ config: { resumeRepoDir, extraPathDirs: [] }, registry: { get: () => agent } });
  await assert.rejects(service.runTailorJob({
    agentId: 'api', jobDescription: 'An advanced degree in museum studies is desirable for this educator role.',
  }, { durable: true }), captured);

  const [instructions, context] = prompt.split('Editable targets and candidate sources:\n');
  assert.match(instructions, /Read-only degree evidence.*matchedKeywords.*missingKeywords.*\n\["MA, Museum Studies"\]/);
  assert.doesNotMatch(prompt, /Valley University|Wood College|2016|2018|guide@|PhD|Private Referee|BA, History/);
  assert.doesNotMatch(context, /Museum Studies/i);
  assert.ok(JSON.parse(context).targets.length);
});

test('degree labels require both a relevant posting and an unambiguous education entry', () => {
  const tex = String.raw`\begin{document}
\section{Education}
\emph{Master of Science in Computer Science}\\
% MA, Computer Science
\verb|BA, Computer Science|
MSc, Example University
BA, Computer Science, 2018
\end{document}`;
  const posting = "Example University prefers a master's in computer science.";
  const match = (source, job) => buildDegreeMatchPrompt(source, job, createResumePrivacy(source));
  assert.equal(match(tex, posting).split('\n').at(-1), '["Master of Science in Computer Science"]');
  assert.equal(match(tex, 'Teach computer science.'), '');
  assert.equal(match(tex, 'An advanced degree in computer sciences is required.'), '');
  assert.equal(match(tex.replace('Education', 'References'), posting), '');
  assert.equal(match(tex.replace('2018', 'Expected 2028'), posting), '');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChatPrompt, buildFeedbackPrompt, buildStructuredChatPrompt, buildTailorPrompt } from '../prompt-builder.mjs';
import { extractLatexSlots } from '../latex-slots.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { DEFAULT_SYSTEM_PROMPT } from '../../extension/shared/system-prompt.js';

test('commented-out resume bullets do not create editable B slot IDs', () => {
  const tex = String.raw`\begin{document}
\section{Experience}
\resumeSubheading{Active}{2026}{Engineer}{City}
\resumeItemListStart
\resumeItem{Built the visible feature.}
% \resumeItem{This comment is hidden.}
\resumeItemListEnd
\end{document}`;
  const slots = extractLatexSlots(tex).slots;
  assert.deepEqual(slots.map((slot) => slot.id), ['B1']);
});

test('custom style replaces built-in and per-master preferences without weakening edit instructions', () => {
  const masterLatex = String.raw`\begin{document}
\section{Experience}
\resumeItem{Tested an inventory service.}
\end{document}`;
  const input = {
    masterFilename: 'resume.tex', masterLatex, currentLatex: masterLatex,
    slots: extractLatexSlots(masterLatex).slots, hasDraft: true,
    skillDoc: 'Always use third-person voice.',
    systemPrompt: 'Use first-person voice. Start each bullet with the outcome.',
    privacy: createResumePrivacy(masterLatex),
    context: { revision: 'v1', targets: [], sources: [{ id: 'user:1', kind: 'user', text: 'Polish my resume.' }] },
  };
  for (const build of [buildTailorPrompt, buildFeedbackPrompt, buildChatPrompt, buildStructuredChatPrompt]) {
    const custom = build(input);
    assert.ok(custom.includes(input.systemPrompt));
    assert.ok(!custom.includes(input.skillDoc));
    assert.doesNotMatch(custom, /(?:omit|avoid) (?:conversational )?first-person|match neighboring bullets in tone|lead with the action|open rewritten bullets with|prioritize its core requirements|35 words/i);
    assert.match(custom, /Never use these preferences as evidence about the candidate/);
    const reset = build({ ...input, systemPrompt: DEFAULT_SYSTEM_PROMPT });
    assert.ok(reset.includes(DEFAULT_SYSTEM_PROMPT));
    assert.ok(reset.includes(input.skillDoc));
    assert.equal(reset, build({ ...input, systemPrompt: '' }));
  }
  const seeded = buildChatPrompt({ ...input, sessionSeeded: true });
  assert.ok(seeded.includes(input.systemPrompt));
  assert.doesNotMatch(seeded, /omit conversational first-person|open rewritten bullets with/i);
  assert.match(seeded, /Preserve whether work was coursework/);

  for (const layoutRetry of [undefined, { keepRequestedWording: true }]) {
    const chat = buildStructuredChatPrompt({ ...input, layoutRetry });
    assert.match(chat, /exact sourceId and quote.*exact claim span.*without \*\* markers/);
    assert.match(chat, /Never cite the custom prompt.*derivedMetric to null.*equivalent rewrites, deletions, and reordering/);
    assert.doesNotMatch(chat, /derivedMetric to null unless helpful/);
    assert.match(chat, /reviewReason/);
    assert.match(chat, /Current request source: user:1/);
    if (layoutRetry) assert.match(chat, /fits strictly on one page/);
  }
});

test('slot generation sees fixed qualifications and project context while only bullets remain editable', () => {
  const masterLatex = String.raw`\begin{document}
jane.doe@example.com
\section{Education}
\resumeSubheading{Example State University}{Expected 2027}{B.S. in Computer Science}{Example City}
\resumeItem{Coursework: Databases and Operating Systems.}
\section{Projects}
\resumeSubheading{Ticket Board}{2026}{Team course project}{}
\resumeItem{Implemented a FastAPI endpoint.}
\resumeProjectHeading{\textbf{CI Sandbox} $|$ \emph{Docker}}{2025}
\resumeItem{Ran local integration tests.}
\section{References}
Reference Contact
\end{document}`;
  const { slots } = extractLatexSlots(masterLatex);
  assert.deepEqual(slots.map(({ id }) => id), ['B1', 'B2']);

  const input = {
    masterFilename: 'resume.tex',
    masterLatex,
    slots,
    jobDescription: 'Required: enrollment in computer science and experience with Docker.',
  };
  for (const prompt of [buildTailorPrompt(input), buildChatPrompt({ ...input, userMessage: 'Generate' })]) {
    assert.match(prompt, /\[B1\][^\n]+Ticket Board[^\n]+Team course project/);
    assert.match(prompt, /\[B2\][^\n]+CI Sandbox[^\n]+Docker/);
    assert.match(prompt, /LOCKED QUALIFICATIONS[^]*B\.S\. in Computer Science[^]*Coursework: Databases and Operating Systems/);
    assert.match(prompt, /impactGaps[^]*Return \[\] when impact evidence is sufficient/);
    assert.doesNotMatch(prompt, /jane\.doe@example\.com|Reference Contact/);
  }
});


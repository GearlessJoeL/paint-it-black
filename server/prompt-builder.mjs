import { extractLatexSlots, extractLockedQualifications } from './latex-slots.mjs';
import { overviewRequestTitle, resumeRequestClauses } from './resume-edits.mjs';
import { createResumePrivacy, isReferenceSectionTitle } from './resume-privacy.mjs';

const PARTTIME_KEYWORDS = [
  'barista',
  'cashier',
  'server',
  'waiter',
  'waitress',
  'retail',
  'sales associate',
  'hospitality',
  'dishwasher',
  'kitchen',
  'food service',
  'hostess',
  'bussing',
  'store associate',
  'stocking',
  'warehouse associate',
  'crew member',
  'front desk',
  'housekeeping',
  'delivery driver',
];

const TECH_KEYWORDS = [
  'software',
  'engineer',
  'developer',
  'backend',
  'frontend',
  'full-stack',
  'fullstack',
  'infrastructure',
  'devops',
  'sre',
  'kubernetes',
  'python',
  'golang',
  'typescript',
  'react',
  'machine learning',
  'data engineer',
  'platform',
  'cloud',
  'intern',
  'co-op',
  'new grad',
  'swe',
];

const SLOT_ARRAY_SCHEMA = {
  type: 'array',
  description:
    'Compact targeted LaTeX slot replacements ([{id, latex}]). Omit unmodified slots. Keep braces balanced and single backslashes.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'latex'],
    properties: {
      id: { type: 'string' },
      latex: { type: 'string' },
    },
  },
};

export const TAILOR_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'companyName',
    'jobTitle',
    'masterUsed',
    'tailoredLatex',
    'matchedKeywords',
    'missingKeywords',
    'changeSummary',
  ],
  properties: {
    companyName: {
      type: 'string',
      description: 'Clean hiring company name (short canonical name, e.g. Acme, Stripe, Google).',
    },
    jobTitle: {
      type: 'string',
      description: 'Clean target job title (e.g. Software Engineer Backend, New Grad SWE).',
    },
    masterUsed: {
      type: 'string',
      description: 'Filename of the master resume used (e.g. resume.tex or resume-parttime.tex).',
    },
    slots: SLOT_ARRAY_SCHEMA,
    tailoredLatex: {
      type: 'string',
      description:
        'Leave empty "" when returning `slots`. Otherwise provide the complete valid LaTeX document from \\documentclass to \\end{document} fitting strictly on 1 page.',
    },
    matchedKeywords: {
      type: 'array',
      items: { type: 'string' },
      description: 'Important JD keywords honestly supported by the master resume.',
    },
    missingKeywords: {
      type: 'array',
      items: { type: 'string' },
      description: 'Important JD requirements NOT present in the master resume (never fabricated).',
    },
    changeSummary: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concise bullets summarizing what changed. Do not expose internal slot IDs such as B1 or SKILLS; describe changes by role, project, or topic.',
    },
    impactGaps: {
      type: 'array',
      items: { type: 'string' },
      description:
        'At most 3 role-relevant impact categories that are absent or weak in the source evidence, such as render-latency reduction or throughput increase. Return [] when the resume has sufficient impact evidence. Never claim the user lacks an accomplishment; these are areas to ask them to confirm.',
    },
  },
};

export const REPAIR_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tailoredLatex', 'fixNotes'],
  properties: {
    slots: SLOT_ARRAY_SCHEMA,
    tailoredLatex: {
      type: 'string',
      description:
        'Leave "" when using `slots`. Otherwise complete repaired LaTeX from \\documentclass to \\end{document} fitting strictly on 1 page.',
    },
    fixNotes: {
      type: 'array',
      items: { type: 'string' },
      description: 'Short notes describing what was tightened or repaired.',
    },
  },
};

export const FEEDBACK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tailoredLatex', 'matchedKeywords', 'missingKeywords', 'changeSummary'],
  properties: {
    intent: { type: 'string', enum: ['edit', 'qa'], description: 'Use qa when the request cannot be applied within existing editable text.' },
    slots: SLOT_ARRAY_SCHEMA,
    tailoredLatex: {
      type: 'string',
      description:
        'Leave "" when using `slots`. Otherwise complete revised LaTeX from \\documentclass to \\end{document} fitting strictly on 1 page.',
    },
    matchedKeywords: { type: 'array', items: { type: 'string' } },
    missingKeywords: { type: 'array', items: { type: 'string' } },
    changeSummary: { type: 'array', items: { type: 'string' } },
    impactGaps: { type: 'array', items: { type: 'string' } },
  },
};

export const CHAT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'reply'],
  properties: {
    intent: {
      type: 'string',
      enum: ['qa', 'edit', 'generate'],
      description:
        "Classify the user message: 'qa' for questions, advice, gap analysis, cover letters, outreach messages, or interview prep (no PDF edit); 'edit' to modify the current tailored resume draft; 'generate' to tailor from the master when no draft exists or when starting fresh.",
    },
    reply: {
      type: 'string',
      description:
        "Helpful, concise response for the chat UI. For 'qa', include the complete answer. For 'edit'/'generate', briefly summarize the updates and any honest gaps.",
    },
    companyName: { type: 'string' },
    jobTitle: { type: 'string' },
    masterUsed: { type: 'string' },
    slots: SLOT_ARRAY_SCHEMA,
    tailoredLatex: {
      type: 'string',
      description:
        "Use only as the complete projected-document representation of wording edits within existing editable fields. Leave \"\" for 'qa' or when returning `slots`.",
    },
    matchedKeywords: { type: 'array', items: { type: 'string' } },
    missingKeywords: { type: 'array', items: { type: 'string' } },
    changeSummary: { type: 'array', items: { type: 'string' } },
    impactGaps: { type: 'array', items: { type: 'string' } },
  },
};

export const UNIFIED_OUTPUT_SCHEMA = CHAT_OUTPUT_SCHEMA;

const EDIT_FACT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['sourceId', 'quote', 'claim'],
  properties: {
    sourceId: { type: 'string' },
    quote: { type: 'string', description: 'Exact factual passage from the source, including any scope qualifiers.' },
    claim: { type: 'string', description: 'Exact words in the proposed resume text supported by this passage.' },
  },
};
const DERIVED_METRIC_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['operation', 'sourceId', 'quote', 'from', 'to', 'unit'],
  properties: {
    operation: { type: 'string', enum: ['percent_decrease', 'percent_increase'] },
    sourceId: { type: 'string' },
    quote: { type: 'string' },
    from: { type: 'number' },
    to: { type: 'number' },
    unit: { type: 'string' },
  },
};

export const STRUCTURED_CHAT_OUTPUT_SCHEMA = {
  ...CHAT_OUTPUT_SCHEMA,
  required: ['intent', 'reply', 'baseRevision', 'operations', 'choices'],
  properties: {
    ...CHAT_OUTPUT_SCHEMA.properties,
    intent: { type: 'string', enum: ['qa', 'clarify', 'edit', 'generate'] },
    baseRevision: { type: 'string', description: 'Copy the current document revision from the prompt.' },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['operation', 'targetId', 'text', 'facts', 'derivedMetric', 'riskLevel', 'reviewReason'],
        properties: {
          operation: { type: 'string', enum: ['rewrite_bullet', 'append_bullet', 'add_skills'] },
          targetId: { type: 'string' },
          text: { type: 'string', description: 'Finished wording as it should appear on the resume, or the requested skill names.' },
          facts: { type: 'array', items: EDIT_FACT_SCHEMA },
          derivedMetric: { anyOf: [DERIVED_METRIC_SCHEMA, { type: 'null' }] },
          riskLevel: { type: 'string', enum: ['low', 'needs_review'] },
          reviewReason: { type: 'string', description: 'Short explanation in the user language when riskLevel is needs_review; empty string otherwise.' },
        },
      },
    },
    choices: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['label', 'text'],
        properties: { label: { type: 'string' }, text: { type: 'string' } },
      },
    },
  },
};

export function buildStructuredChatPrompt({
  context, privacy, skillDoc, masterFilename, masterLatex, hasDraft, jobDescription, companyName, jobTitle, history, layoutRetry, proseRetry,
}) {
  const { revision, targets } = context;
  const sources = context.sources.filter(({ kind }) => kind === 'user' || kind === 'resume');
  const current = sources.filter(({ kind }) => kind === 'user').at(-1);
  const writingGuidance = condenseSkillDoc(skillDoc);
  return privacy.sanitizeText([
    'Interpret the user’s resume request. Return only JSON matching the schema. Use no external tools.',
    'Respond in the user’s language. Preserve the document’s language in resume edits.',
    'For questions or advice return intent qa. For a genuinely ambiguous edit (unclear target or contradictory/hypothetical input) return intent clarify with a focused question and optional choices.',
    'For edits return intent edit, baseRevision, and operations. Keep tailoredLatex empty and slots empty.',
    'Be tolerant of casual, fragmented, or informal user notes: omitted subjects (e.g. "monitored ..."), missing pronouns, shorthand, mixed-language phrasing, or obvious typos (e.g. "terrafrom" -> "Terraform", "k8s" -> "Kubernetes"). Do NOT ask for clarification just because grammar is incomplete when the target role/section and factual action are clear.',
    'The local companion validates and applies every operation. Match an offered target ID and its operation. Use rewrite_bullet for existing bullet or summary paragraph wording. To add a separate bullet, use append_bullet and retain the existing bullets. For add_skills, provide only the new skill names as a comma-separated list.',
    'Match a named employer or role to its offered targets. When the user identifies an existing bullet by its content, use that bullet. Otherwise integrate the fact into a closely related existing bullet under the same role when it fits naturally, preserving its existing facts. Add a separate bullet for unrelated work or when the user explicitly requests one. Offered bullets are listed in document order, and roleId links work targets to eligible sources. Ask which bullet only when the role and placement cannot be inferred.',
    RESUME_NOTE_RULE,
    'Write plain text without LaTeX or Markdown. For each factual segment or skill, copy the finished words from text into facts[].claim. Put the verbatim supporting span from the sourceId in facts[].quote, preserving spelling and scope qualifiers. For example, the note “at the cafe I checked deliveries against invoices. add that to my resume” supports the bullet “Checked deliveries against invoices.” using the quote “I checked deliveries against invoices”. Do not cite a different roleId than the target role.',
    'A user source that mentions multiple employers may contain rolePassages. Cite the passage for the employer where the work took place. If a new employer is absent from the available targets, explain that and ask where the user wants to put the experience.',
    'To add a new fact to an existing bullet, keep the existing fact and give the new fact its own complete sentence in the same bullet, citing each source separately without implying the original work used the newly named technology unless stated.',
    'When adding a named skill to a specific category, use that skills target. Cite the user’s affirmative statement about using the skill if available, even from an earlier turn. An explicit request to add named skills to the user’s own skills section supports those exact skill labels.',
    'The latest user request is the final user source. Resolve “add that” and similar references using earlier listed user sources from this job. When the user explicitly corrects a previously stated number, tool, or detail (e.g. “actually it was 5 tables and 2 clusters” or “上次说错了”), treat the latest user correction as authoritative over earlier turns or the current draft; if multiple roles could match, return intent clarify asking which role with choices. An assistant reply or the job posting is context only.',
    'When the user asks to keep a specific sentence verbatim while making room elsewhere, keep that wording unchanged and shorten another editable bullet if needed to fit one page. Preserve strict factual boundaries: never invent numbers, percentages, durations, or metrics; never convert negated, hypothetical, planned/future, or third-party statements into candidate claims; keep stated scope qualifiers (e.g. prototype, internship, test environment). For a percentage derived from a stated before and after value, use derivedMetric with exact quoted values from the same source, same unit and direction, and use “about” when rounded; otherwise set derivedMetric to null.',
    'Set riskLevel to "low" and reviewReason to "" for straightforward affirmative facts and ordinary resume polishing (including spelling fixes, omitted subjects, and removing first-person pronouns). Set riskLevel to "needs_review" with a concise reviewReason in the user’s language when performing cross-language translation, heavy paraphrasing, or an assumption the user should review before saving.',
    'Use concise resume wording so the requested changes fit on one page. Keep unrelated content, dates, employer names, links, and protected details intact.',
    ...(proseRetry?.length ? [
      'Repair only the operations listed below. Return intent edit and one replacement for each listed operation and targetId. For correctCitation: true, copy each claim unchanged, keep each sourceId and their order, and replace quote with the exact supporting words from that source in its original spelling and grammar. Keep each claim intact, using the original candidate text. For other entries, turn conversational text into a polished bullet while retaining the cited facts. If an exact citation cannot support the wording, omit that operation.',
      `Operations to reword:\n${JSON.stringify(proseRetry)}`,
    ] : []),
    ...(layoutRetry ? [
      'One-page layout retry. Return a complete plan against the same revision, with at most six operations. Keep every approved fact and copy its sourceId and quote verbatim. Keep the original target for an approved rewrite or skill change. Shorten the draft enough to free lines by removing filler and compressing repeated wording. Keep actual tools, qualifications, actions, outcomes, and quantities.',
      ...(layoutRetry.keepSeparateBullet
        ? ['Keep the requested new bullet separate. Recover space from other editable bullets.']
        : ['For an approved append_bullet within a role, you may replace that operation with rewrite_bullet on a closely related existing bullet in that same role. Keep all the original bullet’s facts and cite that bullet’s resume:0 source, then include the requested fact with its original source. Use two compact sentences when the two facts need separate attribution.']),
      'Use the job description to prioritize concise rewrites. If more space is needed, shorten other long editable bullets, focusing on repetitive phrasing and details less central to this posting. Cite the current bullet’s own resume:0 source and preserve its facts. Keep all sections, job headings, dates, and formatting.',
      ...(layoutRetry.previousCandidate ? ['A previous retry still needs room or could not be verified. Return a different plan. Keep every requested claim and its quote, and shorten enough of the longest existing bullets to free another line or two.'] : []),
      ...(layoutRetry.keepRequestedWording ? ['The user requested exact wording. Keep those words unchanged in the approved operations. Make room by shortening a different existing bullet using its own cited facts.'] : []),
      `Verified operations and layout diagnostics:\n${JSON.stringify(layoutRetry)}`,
    ] : []),
    'Use intent generate only for an explicit request to tailor or regenerate from the master. For that specific intent, use the legacy master slot IDs below, leave operations empty, and provide companyName and jobTitle.',
    `Job: ${companyName || ''} · ${jobTitle || ''}`,
    `Existing draft: ${hasDraft ? 'yes' : 'no'}`,
    `Job description (context only):\n${String(jobDescription || '').slice(0, 12000)}`,
    ...(writingGuidance ? [`Resume writing preferences (style only, subject to the edit rules above):\n${writingGuidance}`] : []),
    `Master slots for explicit generation only (${masterFilename}):\n${formatSlotsForPrompt(extractLatexSlots(masterLatex).slots, privacy)}`,
    `Assistant conversation context (not factual evidence): ${JSON.stringify((Array.isArray(history) ? history : [])
      .filter((turn) => turn?.role === 'assistant' && typeof turn.text === 'string').slice(-4)
      .map((turn) => turn.text.slice(0, 800)))}`,
    `Targets and candidate evidence:\n${JSON.stringify({ revision, targets, sources })}`,
    `Current request source: ${current?.id || ''}`,
  ].join('\n\n'));
}

export function selectMasterResume({ requestedMaster, jobTitle = '', jobDescription = '', availableMasters = [] }) {
  const filenames = availableMasters.map((m) => m.filename);
  if (requestedMaster && requestedMaster !== 'auto' && filenames.includes(requestedMaster)) {
    return requestedMaster;
  }

  const combined = `${jobTitle}\n${jobDescription}`.toLowerCase();
  const parttimeScore = PARTTIME_KEYWORDS.reduce(
    (score, kw) => score + (combined.includes(kw) ? 1 : 0),
    0,
  );
  const techScore = TECH_KEYWORDS.reduce(
    (score, kw) => score + (combined.includes(kw) ? 1 : 0),
    0,
  );

  if (parttimeScore >= 2 && techScore === 0 && filenames.includes('resume-parttime.tex')) {
    return 'resume-parttime.tex';
  }
  if (filenames.includes('resume.tex')) {
    return 'resume.tex';
  }
  return filenames[0] || 'resume.tex';
}

/**
 * Extract only tailoring & writing-rubric rules from SKILL.md (omits CLI/git/cover-letter workflows
 * to cut prompt tokens dramatically without losing quality rules).
 */
export function condenseSkillDoc(skillDoc = '') {
  const text = String(skillDoc || '').trim();
  if (!text) return '';
  if (text.length <= 2200) return text;

  const startMarker = text.indexOf('### Tailoring rules');
  const endMarker = text.indexOf('## 3. Hand off');
  if (startMarker !== -1 && endMarker > startMarker) {
    return text.slice(startMarker, endMarker).trim().slice(0, 2600);
  }
  return text.slice(0, 2200);
}

function buildJobMetaLines({ companyHint, jobTitleHint, companyManual, jobTitleManual, pageTitle, sourceUrl }) {
  const lines = [];
  if (companyHint) {
    lines.push(
      companyManual
        ? `User-specified Company (preserve exactly): ${companyHint}`
        : `Unverified scraped Company hint (ignore if location/job-board/wrong; read real company from JD/URL): ${companyHint}`,
    );
  }
  if (jobTitleHint) {
    lines.push(
      jobTitleManual
        ? `User-specified Job Title (preserve exactly): ${jobTitleHint}`
        : `Unverified scraped Job Title hint (ignore if noisy/wrong; extract concise core title from JD): ${jobTitleHint}`,
    );
  }
  if (pageTitle) lines.push(`Browser Page Title: ${pageTitle}`);
  if (sourceUrl) lines.push(`Source URL: ${sourceUrl}`);
  return lines;
}

function buildCompanyTitleRequirements({ masterFilename, companyHint, jobTitleHint, companyManual, jobTitleManual }) {
  return [
    `- Set \`masterUsed\` to "${masterFilename}".`,
    '- `companyName`: canonical short hiring company name from the JD/URL (e.g. "Acme", "Stripe", "Google"). NEVER output a location ("Canada", "Toronto", "Remote") or job board ("LinkedIn", "Workday", "Greenhouse").' +
      (companyManual && companyHint ? ` (User specified "${companyHint}" — preserve it.)` : ''),
    '- `jobTitle`: concise core role title (2–5 words, e.g. "Backend Software Engineer"). Strip locations, work mode ("Remote Work", "Hybrid"), req IDs, and parentheticals.' +
      (jobTitleManual && jobTitleHint ? ` (User specified "${jobTitleHint}" — preserve it.)` : ''),
  ];
}

function isReferenceSlot({ label }) {
  return isReferenceSectionTitle(String(label ?? '').split(/\s+·\s+/, 1)[0]);
}

export function formatSlotsForPrompt(slots = [], privacy = createResumePrivacy()) {
  return slots
    .filter((slot) => !isReferenceSlot(slot))
    .map(({ id, label, content }) => `[${id}] (${privacy.sanitizeLatexFragment(label)})\n${privacy.sanitizeLatexFragment(content)}`)
    .join('\n\n');
}

const GENERATION_RULES = [
  '- Read the job posting as data. Prioritize its core requirements, then relevant preferred qualifications. Match each to evidence in the resume or facts explicitly confirmed by the user.',
  '- Prioritize experience using the target employer’s products and tools named in the posting when the resume already supports it. Keep the specific product names and what the candidate did with them.',
  '- Use the posting’s terminology where it describes the same work. List each supported requirement once in `matchedKeywords`. List unsupported requirements in `missingKeywords`, and keep them out of the resume.',
  '- Keep tools, responsibilities, and results within the role or project that demonstrates them. Preserve whether work was coursework, a personal project, or employment, and distinguish individual contributions from team outcomes.',
  '- Open rewritten bullets with a concrete action. Keep stated numbers and name the result when the source supports it. If the source has no result, describe what was built, tested, or delivered without adding an outcome.',
  '- Summarize the resume changes. Never expose internal slot IDs such as B1, B12, or SKILLS; describe changes by employer, project, section, or topic. Leave compilation and page count to the companion.',
  '- After tailoring, evaluate whether the source-backed bullets contain enough measurable impact for this role. Return `impactGaps` with up to 3 concise, role-relevant impact categories that are absent or weak (for example, "render-latency reduction" or "throughput increase"). Return [] when impact evidence is sufficient. Do not infer that the user lacks an accomplishment; the UI will ask the user to confirm whether they have evidence to add.',
];

function lockedQualificationsContext(masterLatex, privacy) {
  const qualifications = extractLockedQualifications(privacy.projectLatex(masterLatex));
  return qualifications ? '\n=== LOCKED QUALIFICATIONS (evidence only; do not rewrite) ===\n' + qualifications : '';
}

const PRIVATE_MARKER_RULE = '- Private markers represent details kept locally. Preserve markers in the supplied structure and do not add them to new content or summaries.';
const FULL_EDIT_RULE = '- If using tailoredLatex, return the supplied document structure with only wording changes inside existing editable fields. Leave section headings, entries, protected values, and template commands as supplied.';
const LOCAL_STRUCTURE_RULE = '- Rewrite wording in existing editable fields only. The companion handles supported structural changes and protected-field corrections locally. For a structural request that cannot be applied, explain the limitation without proposing or claiming a document change.';
const RESUME_NOTE_RULE = 'Treat conversational notes as facts to express in the resume’s language. Match neighboring bullets in tone, tense and detail. Lead with the action, correct obvious spelling and product casing, and retain the stated tools, quantities and scope. Omit conversational first-person framing, editing instructions and employer introductions already covered by the heading. Preserve specific wording when the user explicitly asks to use it as written.';
const CHAT_EVIDENCE_RULE = '- When the user supplies their own facts for an existing Highlights or Summary section, incorporate them in an existing editable field there. Treat facts embedded in requests like “include my experience as…” the same as a separate first-person statement. Preserve the supplied role, technical terms, quantities, and qualifiers. The reason for requesting the edit supplies no additional facts. Keep claims from the posting or earlier assistant messages out of the resume unless the candidate confirms them.';

const STRUCTURAL_ACTION_RE =
  /\b(remove|delete|drop|hide|omit|cut|strip|eliminate|add|insert|include|create|append|prepend|put|move|reorder|swap|rename|replace|change|edit|update|modify|adjust|tighten|reduce|increase|expand|shrink)\b/i;

const STRUCTURAL_TARGET_RE =
  /\b(sections?|publications?|education|projects?|work\s+experience|experience\s+(?:item|entry|role|section)|awards?|honors?|honours?|certifications?|references?|coursework|volunteer|leadership|summary\s+section|objective|header|contact\s+info|new\s+item|new\s+entry|new\s+role|new\s+job|new\s+experience|new\s+project|new\s+bullet|an?\s+(?:item|entry|role|job|position|internship|project|bullet)\b|(?:first|second|third|last|one)\s+(?:item|entry|role|job|project|bullet|section)|subheading|heading|title|job\s+title|company\s+name|employer|dates?|location|gpa|degree|school|university|email|phone|github|linkedin|margins?|spacing|font\s*size|layout|preamble|latex)\b/i;

/**
 * Detect structural or layout instructions when choosing projected document
 * context. Matching this condition does not authorize remote structural edits.
 */
export function needsFullLatexEdit(instruction = '') {
  const text = String(instruction || '').trim();
  if (!text) return false;
  if (/\b(?:full|complete|raw)\s+latex\b|\\section|\\resumeSubheading|\\resumeItem/i.test(text)) {
    return true;
  }
  return resumeRequestClauses(text).some((clause) =>
    !overviewRequestTitle(clause) && STRUCTURAL_ACTION_RE.test(clause) && STRUCTURAL_TARGET_RE.test(clause));
}

export function shouldUseLatexSlots(slots, instruction) {
  return Array.isArray(slots) && slots.length > 0 && !needsFullLatexEdit(instruction);
}

export function buildTailorPrompt({
  skillDoc,
  masterFilename,
  masterLatex,
  slots = [],
  jobDescription,
  companyHint = '',
  jobTitleHint = '',
  companyManual = false,
  jobTitleManual = false,
  pageTitle = '',
  sourceUrl = '',
  userPrompt = '',
  polishPasses = 1,
  unified = false,
  privacy = createResumePrivacy(masterLatex),
}) {
  const trimmedJd = String(jobDescription || '').trim().slice(0, 14_000);
  const trimmedCustom = String(userPrompt || '').trim();
  const useSlots = shouldUseLatexSlots(slots, trimmedCustom);
  const condensedSkill = condenseSkillDoc(skillDoc);

  const sections = [
    'Tailor the candidate\'s local LaTeX resume to the target job description.',
    'EXECUTION & STRICT GROUNDING RULES:',
    '- Do NOT call any file, shell, or web tools. Everything needed is inline below.',
    '- Return ONLY raw JSON conforming strictly to the JSON Schema (NO markdown fences).',
    PRIVATE_MARKER_RULE,
    LOCAL_STRUCTURE_RULE,
    ...(unified ? ['- Set `intent: "generate"` and write a brief tailored summary in `reply`.'] : []),
    '- NEVER invent skills, tools, metrics, employers, titles, or dates absent from the master resume UNLESS explicitly provided/confirmed by the user below. Put missing JD requirements ONLY in `missingKeywords`.',
    RESUME_NOTE_RULE,
    ...GENERATION_RULES,
    '- Preserve valid LaTeX (`\\%`, `\\&`, `\\$`, `\\#`, `\\_`, `\\textbf{...}`) with single backslashes (keep `\\\\` line breaks in SKILLS). Keep total output strictly to **1 US Letter page**.',
    `- Apply ${polishPasses} writing critique pass(es): keep every original number/tool in rewritten bullets, aim for 35 words or fewer per bullet, avoid first-person pronouns, em dashes, and stock buzzwords.`,
    ...(useSlots
      ? [
          '- OPTIMIZED SLOT OUTPUT: Return ONLY changed `[id]` items in `slots: [{id, latex}]` and leave `tailoredLatex: ""`. Preamble, contact info, Education, Publications, dates, and employers stay locked automatically.',
        ]
      : [
          FULL_EDIT_RULE,
        ]),
    ...buildCompanyTitleRequirements({ masterFilename, companyHint, jobTitleHint, companyManual, jobTitleManual }),
  ];

  if (condensedSkill) {
    sections.push('\n=== TAILORING RUBRIC ===\n' + condensedSkill);
  }

  const jobMetaLines = buildJobMetaLines({
    companyHint,
    jobTitleHint,
    companyManual,
    jobTitleManual,
    pageTitle,
    sourceUrl,
  });

  sections.push(
    '\n=== TARGET JOB DESCRIPTION ===\n' +
      (jobMetaLines.length ? jobMetaLines.join('\n') + '\n\n' : '') +
      trimmedJd,
  );

  if (useSlots) {
    sections.push(`\n=== MASTER EDITABLE SLOTS (${masterFilename}) ===\n` + formatSlotsForPrompt(slots, privacy));
    const lockedContext = lockedQualificationsContext(masterLatex, privacy);
    if (lockedContext) sections.push(lockedContext);
  } else {
    sections.push(`\n=== MASTER RESUME (${masterFilename}) ===\n\`\`\`latex\n${privacy.projectLatex(masterLatex).trim()}\n\`\`\``);
  }


  if (trimmedCustom) {
    sections.push('\n=== USER CUSTOM INSTRUCTIONS ===\n' + trimmedCustom);
  }

  return privacy.sanitizeText(sections.join('\n'));
}

const COMPILER_ERROR_CATEGORIES = [
  [/undefined control sequence/i, 'Undefined control sequence'],
  [/file .* not found/i, 'Missing file or package'],
  [/missing \$ inserted/i, 'Unbalanced math delimiter'],
  [/extra },|too many }|missing }|runaway argument|file ended while scanning/i, 'Unbalanced braces or incomplete argument'],
  [/misplaced alignment tab|extra alignment tab/i, 'Invalid alignment'],
  [/missing \\item/i, 'Malformed list item'],
  [/illegal unit of measure|missing number, treated as zero/i, 'Invalid dimension'],
  [/unicode character .*not set up|inputenc error/i, 'Unsupported character'],
];

function safeCompilerError(error) {
  // TeX error context can contain arbitrary source lines or local file paths.
  // Classify the error locally and forward only a fixed label and line number.
  const diagnostic = String(error ?? '');
  const heading = diagnostic.split(/\r?\n|\s+\|\s+/, 1)[0];
  const category = COMPILER_ERROR_CATEGORIES.find(([pattern]) => pattern.test(heading))?.[1] || 'Compiler error';
  const line = /(?:^|[\n|]\s*)l\.(\d{1,6})\b/.exec(diagnostic)?.[1];
  return category + (line ? ' near line ' + line : '') + '.';
}

export function summarizeCompileDiagnostics(compileResult) {
  const summary = compileResult.logSummary || {};
  const issues = [];
  if (!compileResult.ok) {
    const exit = Number.isSafeInteger(compileResult.exitCode) ? ` (exit ${compileResult.exitCode})` : '';
    issues.push(`LaTeX compilation failed${exit}.`);
    for (const error of (summary.errors || []).slice(0, 5)) issues.push(safeCompilerError(error));
  }
  if (Number.isSafeInteger(summary.pageCount) && summary.pageCount > 1) {
    issues.push(
      `Page count is ${summary.pageCount} (MUST be strictly 1 page). Tighten verbose bullets cleanly without dropping roles, education, or factual metrics.`,
    );
  }
  if (summary.hasSevereOverfull) {
    for (const [axis, boxes] of [['horizontal', summary.overfullHbox], ['vertical', summary.overfullVbox]]) {
      for (const box of (boxes || []).slice(0, 5)) {
        const width = Number.isFinite(box.pt) && box.pt >= 0 ? ` by ${box.pt} pt` : '';
        const line = /^\d{1,6}(?:--?\d{1,6})?$/.test(box.line || '') ? ` at lines ${box.line}` : '';
        issues.push(`Overfull ${axis} box${width}${line}.`);
      }
    }
  }
  return issues.join('\n\n');
}

export function buildRepairPrompt({
  masterLatex,
  previousLatex,
  slots = [],
  compileResult,
  companyName = '',
  jobDescription = '',
  preserveSlots = false,
  sessionSeeded = false,
  unified = false,
  privacy = createResumePrivacy(masterLatex, previousLatex),
}) {
  const useSlots = slots.length > 0 && (preserveSlots || compileResult.ok);
  const sections = [
    'Fix the LaTeX/layout issues below so the resume compiles cleanly to strictly **1 page** with minimal overfull warnings.',
    '- Do NOT call tools; return ONLY raw JSON.',
    PRIVATE_MARKER_RULE,
    LOCAL_STRUCTURE_RULE,
    ...(unified ? ['- Set `intent: "edit"` and briefly note fixes in `reply`.'] : []),
    '- When tightening bullets, retain grounded use of the target employer’s products and tools relevant to the posting. Condense less relevant wording first.',
    '- Keep all facts, numbers, dates, and escapes valid (`\\%`, `\\&`, `\\$`, `\\_`).',
    ...(useSlots
      ? ['- Return ONLY updated slots in `slots` (leave `tailoredLatex: ""`).']
      : [FULL_EDIT_RULE, '- Return complete fixed LaTeX in `tailoredLatex` (and `slots: []`).']),
    '\n=== ISSUES TO FIX ===\n' + summarizeCompileDiagnostics(compileResult),
    ...(companyName || jobDescription
      ? [`\n=== TARGET JOB (CONTEXT ONLY) ===\n${companyName}\n${String(jobDescription).slice(0, 14000)}`] : []),
  ];

  if (useSlots) {
    sections.push('\n=== CURRENT SLOTS ===\n' + formatSlotsForPrompt(slots, privacy));
  } else {
    sections.push(`\n=== PREVIOUS LATEX ===\n\`\`\`latex\n${privacy.projectLatex(previousLatex).trim()}\n\`\`\``);
    if (!sessionSeeded) {
      sections.push(`\n=== MASTER RESUME (REFERENCE) ===\n\`\`\`latex\n${privacy.projectLatex(masterLatex).trim()}\n\`\`\``);
    }
  }

  return privacy.sanitizeText(sections.join('\n'));
}

export function buildFeedbackPrompt({
  skillDoc,
  masterFilename,
  masterLatex,
  currentLatex,
  slots = [],
  jobDescription,
  companyName = '',
  jobTitle = '',
  feedback = '',
  polishPasses = 1,
  privacy = createResumePrivacy(masterLatex, currentLatex),
}) {
  const trimmedJd = String(jobDescription || '').trim().slice(0, 12_000);
  const useSlots = shouldUseLatexSlots(slots, feedback);
  const condensedSkill = condenseSkillDoc(skillDoc);

  const sections = [
    'Revise the tailored resume from user feedback while keeping strictly 1 page and zero unrequested fabrication.',
    '- Do NOT call tools; return ONLY raw JSON.',
    PRIVATE_MARKER_RULE,
    LOCAL_STRUCTURE_RULE,
    '- For an unsupported structural change, set `intent: "qa"`, leave both edit fields empty, and keep the draft unchanged.',
    '- Incorporate explicitly supplied facts only where they belong in an existing editable field.',
    RESUME_NOTE_RULE,
    `- Apply ${polishPasses} writing critique pass(es) on changed lines (CAR, <=~35 words, no buzzwords, valid LaTeX single backslashes).`,
    '- After revising, evaluate whether the source-backed bullets contain enough measurable impact for this role. Return `impactGaps` with up to 3 concise, role-relevant impact categories that are absent or weak, or [] when sufficient. Do not infer that the user lacks an accomplishment; these are areas to ask them to confirm.',
    ...(useSlots
      ? ['- Return ONLY modified `[id]` slots in `slots` (leave `tailoredLatex: ""`).']
      : [FULL_EDIT_RULE]),
    `\n=== TARGET ROLE ===\nCompany: ${companyName || 'Target Company'} | Job Title: ${jobTitle || 'Target Role'} | Master: ${masterFilename}`,
    '\n=== USER FEEDBACK ===\n' + String(feedback || '').trim(),
  ];

  if (useSlots) {
    sections.push('\n=== CURRENT DRAFT SLOTS ===\n' + formatSlotsForPrompt(slots, privacy));
    const facts = extractLatexSlots(masterLatex).slots
      .filter((slot) => !isReferenceSlot(slot))
      .map(({ label, content }) => `- (${privacy.sanitizeLatexFragment(label)}) ${privacy.sanitizeLatexFragment(content)}`)
      .join('\n');
    if (facts) sections.push('\n=== MASTER FACTS (REFERENCE ONLY) ===\n' + facts);
    const qualifications = lockedQualificationsContext(masterLatex, privacy);
    if (qualifications) sections.push(qualifications);
  } else {
    sections.push(`\n=== CURRENT LATEX DRAFT ===\n\`\`\`latex\n${privacy.projectLatex(currentLatex).trim()}\n\`\`\``);
    sections.push(`\n=== MASTER RESUME (${masterFilename}, FACT REFERENCE) ===\n\`\`\`latex\n${privacy.projectLatex(masterLatex).trim()}\n\`\`\``);
  }

  if (condensedSkill) sections.push('\n=== RUBRIC ===\n' + condensedSkill);
  if (trimmedJd) sections.push('\n=== JOB DESCRIPTION ===\n' + trimmedJd);

  return privacy.sanitizeText(sections.join('\n'));
}

export function buildChatPrompt({
  skillDoc,
  masterFilename,
  masterLatex,
  currentLatex = '',
  slots = [],
  hasDraft = false,
  jobDescription = '',
  companyName = '',
  jobTitle = '',
  companyManual = false,
  jobTitleManual = false,
  pageTitle = '',
  sourceUrl = '',
  history = [],
  userMessage = '',
  polishPasses = 1,
  sessionSeeded = false,
  privacy = createResumePrivacy(masterLatex, currentLatex),
}) {
  const fullLatexMode = needsFullLatexEdit(userMessage);
  const useSlots = shouldUseLatexSlots(slots, userMessage);
  const activeLatexSource = privacy.projectLatex(hasDraft && currentLatex ? currentLatex : masterLatex).trim();
  const recentHistory = (Array.isArray(history) ? history : [])
    .slice(fullLatexMode ? -10 : -6)
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.text || '').trim().slice(0, fullLatexMode ? 1500 : 800)}`)
    .filter(Boolean);

  // Fast delta prompt when reusing the already-seeded hot worker for the same job
  if (sessionSeeded) {
    const deltaSections = [
      'Continue this resume session:',
      PRIVATE_MARKER_RULE,
      LOCAL_STRUCTURE_RULE,
      '- Choose `intent`: `"qa"` (questions/advice/cover letter/outreach — no PDF edit, set `slots: []`, `tailoredLatex: ""`), `"edit"` (modify current draft), or `"generate"` (rebuild from scratch or when no draft exists yet).',
      '- NEVER invent facts/skills absent from master UNLESS explicitly provided or confirmed by the user in this conversation (e.g. a new role, project, or details the user asked you to add).',
      CHAT_EVIDENCE_RULE,
      RESUME_NOTE_RULE,
      ...(useSlots
        ? ['- For edits, return ONLY changed `[id]` slots in `slots` (leave `tailoredLatex: ""`). Keep strictly 1 page and single LaTeX backslashes.']
        : [
            FULL_EDIT_RULE,
            '- If applying supported wording edits using the full projected document, return it in `tailoredLatex` and set `slots: []`.',
          ]),
      'FOR `"generate"`:',
      ...GENERATION_RULES,
      userMessage ? `\n=== USER MESSAGE ===\n${String(userMessage).trim()}` : '',
    ];
    deltaSections.push(
      '- For any generated or edited resume, return `impactGaps` using the same evidence-gap rule. Return [] when no follow-up is needed. Do not mention internal slot IDs in `reply` or `changeSummary`; use employer/project names instead.',
    );
    if (fullLatexMode && activeLatexSource) {
      deltaSections.push(
        `\n=== FULL ${hasDraft ? 'CURRENT LATEX DRAFT' : `MASTER RESUME (${masterFilename})`} ===\n\`\`\`latex\n${activeLatexSource}\n\`\`\``,
      );
    } else if (useSlots && hasDraft) {
      deltaSections.push('\n=== CURRENT DRAFT SLOTS (for ID reference) ===\n' + formatSlotsForPrompt(slots, privacy));
    }
    return privacy.sanitizeText(deltaSections.filter(Boolean).join('\n'));
  }

  const trimmedJd = String(jobDescription || '').trim().slice(0, 12_000);
  const condensedSkill = condenseSkillDoc(skillDoc);

  const sections = [
    'You are a local Resume Tailor assistant inside the user\'s Chrome sidebar.',
    'INTENT ROUTING (CHOOSE ONE `intent`):',
    '1. `"qa"` — Questions, gap analysis, cover letter, outreach DM, interview prep (no PDF edit). Set `slots: []`, `tailoredLatex: ""`, full answer in `reply`.',
    hasDraft
      ? '2. `"edit"` — Revise wording in the current draft’s editable fields (keep 1 page and summarize changes in `reply`).'
      : '2. `"generate"` — No draft exists yet; tailor the master’s existing editable fields for a 1-page resume (summarize in `reply`).',
    ...(hasDraft ? ['3. `"generate"` — Only if user asks to start fresh or switch master resume.'] : []),
    '',
    'RULES:',
    '- No external tool calls; return ONLY raw JSON matching schema.',
    PRIVATE_MARKER_RULE,
    LOCAL_STRUCTURE_RULE,
    '- Never fabricate facts/metrics/skills missing from master UNLESS explicitly provided or confirmed by the user in this conversation.',
    CHAT_EVIDENCE_RULE,
    RESUME_NOTE_RULE,
    ...(useSlots
      ? ['- For `"edit"`/`"generate"`, prefer compact `slots: [{id, latex}]` (leave `tailoredLatex: ""`) with single LaTeX backslashes.']
      : [
          FULL_EDIT_RULE,
          '- If applying supported wording edits using the full projected document, return it in `tailoredLatex` and set `slots: []`.',
        ]),
    `- ${polishPasses} writing critique pass(es) (CAR, <=~35 words/bullet, no buzzwords, valid escapes).`,
    ...buildCompanyTitleRequirements({
      masterFilename,
      companyHint: companyName,
      jobTitleHint: jobTitle,
      companyManual,
      jobTitleManual,
    }),
    'FOR `"generate"`:',
    ...GENERATION_RULES,
    '- For any generated or edited resume, return `impactGaps` using the same evidence-gap rule. Return [] when no follow-up is needed. Do not mention internal slot IDs in `reply` or `changeSummary`; use employer/project names instead.',
  ];

  if (condensedSkill) sections.push('\n=== RUBRIC ===\n' + condensedSkill);

  const jobMeta = buildJobMetaLines({
    companyHint: companyName,
    jobTitleHint: jobTitle,
    companyManual,
    jobTitleManual,
    pageTitle,
    sourceUrl,
  });
  if (jobMeta.length || trimmedJd) {
    sections.push(
      '\n=== ACTIVE JOB DESCRIPTION ===\n' +
        (jobMeta.length ? jobMeta.join('\n') + '\n\n' : '') +
        (trimmedJd || '(No job description loaded yet)'),
    );
  }

  if (useSlots) {
    sections.push(
      `\n=== ${hasDraft ? 'CURRENT DRAFT SLOTS' : 'MASTER EDITABLE SLOTS'} (${masterFilename}) ===\n` +
        formatSlotsForPrompt(slots, privacy),
    );
    const lockedContext = lockedQualificationsContext(masterLatex, privacy);
    if (lockedContext) sections.push(lockedContext);
  } else {
    if (hasDraft && currentLatex) {
      sections.push(`\n=== CURRENT LATEX DRAFT ===\n\`\`\`latex\n${privacy.projectLatex(currentLatex).trim()}\n\`\`\``);
    }
    sections.push(`\n=== MASTER RESUME (${masterFilename}) ===\n\`\`\`latex\n${privacy.projectLatex(masterLatex).trim()}\n\`\`\``);
  }


  if (recentHistory.length > 0) {
    sections.push('\n=== RECENT CONVERSATION ===\n' + recentHistory.join('\n'));
  }

  sections.push('\n=== USER MESSAGE ===\n' + String(userMessage || '').trim());

  return privacy.sanitizeText(sections.join('\n'));
}

export function buildJobMarkdown({
  companyName,
  jobTitle,
  sourceUrl,
  extractedKeywords,
  matchedKeywords,
  missingKeywords,
  jobDescription,
}) {
  const kw = extractedKeywords || {};
  const listSection = (heading, items) => {
    if (!Array.isArray(items) || items.length === 0) return null;
    return `- **${heading}:**\n${items.map((item) => `  - ${item}`).join('\n')}`;
  };

  const parts = [
    listSection('Education Requirements', kw.educationRequirements),
    listSection('Required Skills', kw.requiredSkills),
    listSection('Preferred Skills', kw.preferredSkills),
    listSection('Experience Requirements', kw.experienceRequirements),
    listSection('Key Responsibilities', kw.keyResponsibilities),
    listSection('Domain Keywords', kw.domainKeywords),
    listSection('Matched Keywords', matchedKeywords),
    listSection('Missing Requirements (Not on Master)', missingKeywords),
  ].filter(Boolean);

  return [
    `# ${companyName} — ${jobTitle}`,
    '',
    sourceUrl ? `**Source:** ${sourceUrl}\n` : '',
    '## Extracted Keywords & Requirements',
    '',
    parts.length ? parts.join('\n') : '_No structured keywords extracted._',
    '',
    '---',
    '',
    '## Original Job Description',
    '',
    String(jobDescription || '').trim(),
    '',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

import {
  applyLatexSlots,
  extractCompatibleSlotUpdates,
  extractLatexSlots,
  extractLockedQualifications,
  hasNewRedactionPlaceholders,
  isInlineResumeLatex,
  isResumeOverviewSection,
  resumeDocumentRange,
  resumeSections,
  sanitizeLatexCommands,
  visibleResumeBulletStarts,
} from './latex-slots.mjs';
import { stripLatexComments } from './latex-comments.mjs';
import { plainExperienceText } from './experience-library.mjs';
import { privateValueTokens } from './resume-privacy.mjs';

function plainWords(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/\\[a-z@]+/g, ' ')
    .replace(/\\([^a-z])/g, '$1');
}

function singularAcronyms(text) {
  return String(text ?? '').replace(/\b([A-Z][A-Z0-9]+)s\b/g, '$1');
}

function phrase(text) {
  // Retain symbols that distinguish names such as C, C++ and C#.
  return ' ' + (plainWords(singularAcronyms(text)).match(/[\p{L}\p{N}+#]+/gu) || []).join(' ') + ' ';
}

const DURATION_UNIT = '(?:years?|yrs?|months?|weeks?|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)';
const NUMBER_WORDS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS_WORDS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const SMALL_NUMBER = `(?:${NUMBER_WORDS.join('|')}|(?:${TENS_WORDS.join('|')})(?:[ -](?:${NUMBER_WORDS.slice(1, 10).join('|')}))?)`;
const SPOKEN_DURATION = new RegExp(`\\b(${SMALL_NUMBER})[ -]+(?=${DURATION_UNIT}\\b)`, 'g');
const HYPHENATED_DURATION = new RegExp(`(\\d)[-‐‑](?=${DURATION_UNIT}\\b)`, 'g');

function normalizeDurations(text) {
  return text.replace(SPOKEN_DURATION, (_, words) => {
    const [first, second] = words.split(/[ -]/);
    const small = NUMBER_WORDS.indexOf(first);
    return small >= 0 ? small : 10 * (TENS_WORDS.indexOf(first) + 2) + (second ? NUMBER_WORDS.indexOf(second) : 0);
  }).replace(HYPHENATED_DURATION, '$1 ');
}

function numericClaims(text) {
  const visible = normalizeDurations(
    plainWords(String(text ?? '').replace(/\\times\b/g, '×')).replace(/[{}]/g, '').replace(/~/g, ' '),
  );
  const numbers = /(?<![\p{L}\p{N}.,])([$€£¥])?([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?)(\+)?(?:(?:\s*(%|×|x\b|percent\b|milliseconds?\b|ms\b|seconds?\b|secs?\b|minutes?\b|mins?\b|hours?\b|hrs?\b|days?\b|weeks?\b|months?\b|years?\b|yrs?\b))|([a-z]+))?(?![\p{L}\p{N}]|[.,]\d)/gu;
  const units = {
    percent: '%', x: '×', milliseconds: 'ms', millisecond: 'ms',
    seconds: 'second', secs: 'second', sec: 'second',
    minutes: 'minute', mins: 'minute', min: 'minute',
    hours: 'hour', hrs: 'hour', hr: 'hour',
    days: 'day', weeks: 'week', months: 'month', years: 'year', yr: 'year', yrs: 'year',
  };
  const bounds = {
    'more than': '>', over: '>', 'at least': '>=', 'up to': '<=', under: '<', 'less than': '<',
  };
  const quantities = [...visible.matchAll(numbers)].map((match) => {
    const [, currency = '', raw, plus, unit, attached] = match;
    const amount = raw.replace(/,(?=\d{3}(?:[,.]|$))/g, '').replace(',', '.');
    const suffix = unit || attached || '';
    const prefix = visible.slice(Math.max(0, match.index - 24), match.index)
      .match(/\b(more than|over|at least|up to|under|less than)\s+$/)?.[1];
    return {
      value: currency + Number(amount),
      unit: units[suffix] || suffix,
      bound: bounds[prefix] || (plus ? '>=' : ''),
      start: match.index,
      end: match.index + match[0].length,
    };
  });
  return new Set(quantities.map((quantity, index) => {
    const next = quantities[index + 1];
    const range = next && /^(?:\s+(?:to|and)\s+|\s*[-–—至到]+\s*)$/u.test(visible.slice(quantity.end, next.start));
    return quantity.bound + quantity.value + (quantity.unit || (range ? next.unit : ''));
  }));
}

function technicalTerms(text) {
  return Array.from(singularAcronyms(text).normalize('NFKC')
    .replace(/\\[A-Za-z@]+/g, ' ').replace(/\\#/g, '#')
    .matchAll(/\.[A-Za-z]{2,}|[A-Za-z][A-Za-z0-9]*(?:\+\+|#)?/g), ([term]) => term);
}

function highSignalTerm(term) {
  return /^\.|(?:\+\+|#)$|[a-z][A-Z]|^[A-Z][A-Z\d]{1,5}s?$/.test(term);
}

const REQUIREMENT_LEAD = /\b(?:(?:experience|expertise|familiarity|fluency|knowledge|proficiency|training)\s+(?:with|in|of|using)|(?:evidence|proof)\s+of|need(?:s|ed)?|requires?|must\s+(?:have|know)|(?:required|preferred|skills|tools|technologies|qualifications|requirements|certifications)\s*:)\s*/i;
const REQUIREMENT_TAIL = /\s+(?:(?:experience|expertise|familiarity|fluency|knowledge|training|certification|proficiency)(?:\s+(?:is\s+)?(?:required|preferred|expected))?|(?:is\s+)?(?:required|preferred|expected))\s*$/i;
const REQUIREMENT_HEADING = /^(?:(?:minimum|basic|essential|required|preferred|technical)\s+)?(?:skills|tools|technologies|qualifications|requirements|certifications)\s*:?\s*$/i;
const LIST_ITEM = /^(?:[-*•]\s+|\d+[.)]\s+)(.*)/u;

function listedRequirements(text) {
  const terms = [];
  let inList = false;
  for (const line of text.split(/[\r\n]+/)) {
    if (REQUIREMENT_HEADING.test(line.trim())) {
      inList = true;
      continue;
    }
    const item = line.trim().match(LIST_ITEM);
    inList = inList && Boolean(item);
    for (const clause of (item?.[1] || line).split(/(?<=[.!?])\s+|;/u)) {
      const sentence = clause.trim().replace(/[.!?]+$/, '');
      const lead = sentence.match(REQUIREMENT_LEAD);
      if (!lead && !inList && !REQUIREMENT_TAIL.test(sentence)) continue;
      const list = lead ? sentence.slice(lead.index + lead[0].length) : sentence;
      for (const part of list.replace(REQUIREMENT_TAIL, '').split(/\s*[,/]\s*|\b(?:and|or)\s+/i)) {
        const term = part.trim();
        if (/^(?:a|an|the|any|our|your|you|work|ability|candidates?|applicants?)\b/i.test(term)) continue;
        // Named qualifications can be short, multiword, or lowercase in a list.
        if (/^\.?[\p{L}\p{N}][\p{L}\p{N}.+#-]*(?:[ -][\p{L}\p{N}][\p{L}\p{N}.+#-]*){0,3}$/u.test(term)) {
          terms.push(term);
        }
      }
    }
  }
  return terms;
}

function jobRequirementTerms(description) {
  const text = String(description ?? '').normalize('NFKC');
  const terms = new Set(listedRequirements(text).map(phrase));
  // Outside requirement lists, rely on stronger name signals in prose.
  for (const match of text.matchAll(/\b[A-Z][a-z]{3,}\b/g)) {
    const before = text.slice(0, match.index).trimEnd();
    const after = text.slice(match.index + match[0].length);
    if (!before || /[.!?]$/.test(before) ||
        /\b(?:based|located|work(?:ing)?|office|headquarters)\s+(?:in|near|from)$/i.test(before) ||
        /\b[A-Z][a-z]+\s+$/.test(text.slice(0, match.index)) ||
        /^\s+[A-Z][a-z]+\b/.test(after)) continue;
    terms.add(phrase(match[0]));
  }
  return terms;
}

function namesInExperience(content) {
  const names = new Set();
  const parts = /\b[\p{Lu}][\p{L}\p{M}\d]*(?:[.-][\p{L}\p{M}\d]+)*/gu;
  const visible = plainExperienceText(content);
  for (const match of visible.matchAll(parts)) {
    const before = visible.slice(0, match.index).trimEnd();
    const isSentenceStart = !before || /[.!?]$/.test(before);
    if (!isSentenceStart || highSignalTerm(match[0])) names.add(phrase(match[0]));
  }
  // A title-cased tool can start the bullet or be explicitly typeset as a name.
  for (const [, marked] of content.matchAll(/\\(?:textbf|textit|texttt|emph)\s*\{([^{}]+)\}/g)) {
    if (/^[\p{Lu}][\p{L}\p{M}\d.+#-]*(?: [\p{Lu}][\p{L}\p{M}\d.+#-]*){0,3}$/u.test(marked)) {
      names.add(phrase(marked));
    }
  }
  return names;
}

function jobEvidenceWords(text) {
  return phrase(plainExperienceText(text).replace(/(\p{L})[’']s\b/giu, '$1'));
}

export function protectedJobEvidence(latex, { companyName = '', jobDescription = '' } = {}) {
  const companyLabel = String(companyName ?? '').normalize('NFKC').trim()
    .replace(/(?:,\s*|\s+)(?:Inc(?:orporated)?|LLC|Ltd|Limited|Corp(?:oration)?|PLC|GmbH|LLP)\.?$/iu, '');
  const company = phrase(companyLabel);
  const companyProduct = company.length > 2
    ? new RegExp(`(?<![\\p{L}\\p{N}])${companyLabel.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')}(?:['’]s)?\\s+([A-Za-z][A-Za-z0-9]*)`, 'giu')
    : null;
  const jd = phrase(jobDescription);
  const requirements = jobRequirementTerms(jobDescription);
  const protectedSlots = new Map();
  for (const { id, kind, label, content } of extractLatexSlots(latex).slots) {
    if (kind !== 'bullet' || isResumeOverviewSection(label.split(' · ')[0])) continue;
    const visible = jobEvidenceWords(content);
    const terms = new Set([...requirements].filter((term) => term.length > 2 && visible.includes(term)));
    const companyExperience = companyProduct && visible.includes(company);
    if (companyExperience) {
      terms.add(company);
      for (const [, tool] of plainExperienceText(content).matchAll(companyProduct)) {
        if (highSignalTerm(tool)) terms.add(phrase(`${companyLabel} ${tool}`));
      }
    }
    for (const name of namesInExperience(content)) {
      const token = name.trim();
      const namedProduct = /\p{L}{4,}/u.test(token);
      if (jd.includes(name) || (companyExperience && namedProduct && name !== company)) terms.add(name);
    }
    if (terms.size) protectedSlots.set(id, [...terms]);
  }
  return protectedSlots;
}

export function preservesJobEvidence(text, terms) {
  if (!terms?.length) return true;
  const visible = jobEvidenceWords(text);
  return terms.every((term) => visible.includes(term));
}

export function resumeRequestClauses(value) {
  return String(value ?? '').split(/(?<=[.!?])\s+|(?<=[。！？])\s*|[\r\n]+|(?:[,;]\s*|\s+(?:and|then)\s+)(?=(?:please\s+)?(?:add|include|mention|incorporate|put|insert|append)\b)/iu)
    .map((clause) => clause.trim()).filter(Boolean);
}

export function overviewRequestTitle(clause) {
  return parseOverviewRequest(clause)?.title || '';
}

function parseOverviewRequest(clause) {
  const request = clause.match(/^(?:please\s+)?(?:(?:i|we)\s+(?:wanna|want to|would like to|need to)\s+|(?:i|we)['’]d like to\s+|(?:can|could|would|will) you\s+)?(?:please\s+)?(?:add|include|mention|incorporate|put|work)\s+(.+)$/i);
  if (!request) return null;
  const content = request[1];
  for (const separator of content.matchAll(/\s+(?:to|in|into|under)\s+/gi)) {
    const subject = content.slice(0, separator.index).trim();
    if (/\b(?:new|a|an)\s+(?:bullet|section|heading|entry)\b/i.test(subject)) return null;
    const title = content.slice(separator.index + separator[0].length)
      .split(/,?\s+(?:to|so|because)\s+|\s+for\s+(?:this|the)\s+(?:job|role|posting|application)\b/i, 1)[0]
      .replace(/[.!?]+$/, '').replace(/^(?:the|my|our)\s+/i, '')
      .replace(/^existing\s+|\s+section$/gi, '').trim();
    if (isResumeOverviewSection(title)) return { title, subject };
  }
  return null;
}

function overviewEvidenceTarget(clauses, source) {
  const requests = clauses.map(parseOverviewRequest).filter(Boolean);
  const titles = [...new Set(requests.map(({ title }) => phrase(title)))];
  if (titles.length !== 1) return { requested: titles.length > 0 };
  const [title] = titles;
  const sections = resumeSections(source).filter((section) => isResumeOverviewSection(section.title));
  const exact = sections.filter((section) => phrase(section.title) === title);
  const matches = exact.length || ![' highlights ', ' summary '].includes(title)
    ? exact : sections.filter((section) => phrase(section.title).includes(title));
  return {
    requested: true,
    section: matches.length === 1 ? matches[0] : null,
    facts: requests.map(({ subject }) => embeddedUserFact(subject)).filter(Boolean),
  };
}

function embeddedUserFact(subject) {
  const claim = subject.replace(/^that\s+/i, '');
  if (NONFACTUAL_EVIDENCE.test(claim) || DIRECTIVE_CLAUSE.test(claim) ||
      /\b(?:pretend|invent|fabricate|make up|(?:claim|say|imply|assert) (?:that|i|we)|as if|hypothetical|plan to|want to|hope to|intend to|going to|planned|future|aspirational|job (?:posting|description)|(?:the|this) posting|(?:the|this) gap)\b/i.test(claim)) return '';
  if (userStatements(claim).length) return claim;
  const owned = /^(?:my|our)\s+(?:[\p{L}\p{N}+.\-]+\s+){0,5}(?:experience|background|work|employment|role|research|projects?|publications?|papers?|training|certifications?|qualifications?|credentials?)\b/iu;
  return owned.test(claim) ? claim : '';
}

const CONVERSATIONAL_OPENER = /^(?:(?:yes|sure|correct|right|indeed|absolutely|actually)\s*[,–—:]\s*|(?:对|對|是的|没错|沒錯)[，,]\s*)/iu;
const EVIDENCE_SCOPE = /^(?:(?:at|in|for|on)\s+([^,]+),\s*|在([^，,]+)[，,]\s*)/iu;
const ENGLISH_SUBJECT = /^(?:i|we)(?:['’]ve)?\s+/i;
const EVIDENCE_MODIFIERS = /^(?:(?:have|also|actually|already|personally|previously|recently|directly|successfully|just)\s+)*/i;
const ENGLISH_ACHIEVEMENT = /^(?:built|used|managed|led|worked|reduced|improved|increased|cut|trained|completed|earned|coordinated|created|maintained|processed|handled|served|supported|delivered|organi[sz]ed|wrote|written|tested|saved|implemented|designed|developed|deployed|automated|optimi[sz]ed|architected|analy[sz]ed|repaired|diagnosed|resolved|audited|evaluated|researched|advised|taught|won|negotiated|recruited|translated|scheduled|published|authored|co-?authored|presented|achieved|received|facilitated|conducted|administered|streamlined|upgraded|hold)\b/i;
const ENGLISH_QUALIFICATION = /^(?:have|had)\s+(?:(?:(?:more than|over|at least)\s+)?\d|(?:(?:a|an|several)\s+)?(?:publications?|papers?|experience|certifications?)\b)/i;
const CHINESE_ACHIEVEMENT = /^我(?:曾经|曾|已经)?(?:使用|负责|協調|协调|管理|完成|建立|培训|培訓|处理|處理|缩短|縮短|减少|減少|提高|带领|帶領|开发|開發)/u;
const NONFACTUAL_EVIDENCE = /[?？]$|\b(?:no|not|never|except|if|unless|hypothetically|(?:didn|don|haven|couldn|wouldn|shouldn)['’]t|(?:might|may|could|would|should) have|(?:i|we|and|but|then)\s+(?:might|could|would|should|will|may)|(?:plan(?:ned)?|intend(?:ed)?|hope[ds]?|want(?:ed)?)\s+to)\b|没有|沒有|从未|從未|可能|如果|假如/iu;
const DIRECTIVE_CLAUSE = /(?:[,;:]\s*|\b(?:and|but|then)\s+)(?:please\s+)?(?:add|include|insert|mention|claim|state|say|write|put|list|pretend|suppose|imagine|assume)\b/i;
const TRAILING_ORDINAL = /\s+(?:on|in|for)\s+(?:bullet\s+|B)(\d+)[.!]?$/i;

function userStatements(value) {
  return String(value ?? '').split(/(?<=[.!?])\s+|(?<=[。！？])\s*|[\r\n]+/u)
    .flatMap((sentence) => {
      const statement = sentence.trim().replace(CONVERSATIONAL_OPENER, '');
      const scope = statement.match(EVIDENCE_SCOPE);
      const body = statement.slice(scope?.[0].length || 0);
      if (NONFACTUAL_EVIDENCE.test(statement) || DIRECTIVE_CLAUSE.test(body)) return [];
      const ordinal = scope ? null : body.match(TRAILING_ORDINAL);
      const claim = ordinal ? body.slice(0, ordinal.index) : body;
      const subject = claim.match(ENGLISH_SUBJECT);
      const assertion = subject ? claim.slice(subject[0].length) : '';
      const target = ordinal ? `B${ordinal[1]}` : scope?.[1] || scope?.[2] || '';
      const english = ENGLISH_ACHIEVEMENT.test(assertion.replace(EVIDENCE_MODIFIERS, '')) || ENGLISH_QUALIFICATION.test(assertion);
      return CHINESE_ACHIEVEMENT.test(claim) || english ? [{ claim, target }] : [];
    });
}

const CALENDAR_WORD = /^(?:\d+(?:[年月日]\d*)*|q[1-4]|present|current|now|to|through|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/u;

function scopedUserStatements(statements, slot, bullets) {
  const context = slot?.kind === 'bullet' ? statements.filter(({ target, claim }) => {
    const ordinal = target.trim().match(/^(?:bullet\s+|B)(\d+)$/i);
    if (ordinal) return slot.id === `B${Number(ordinal[1])}`;
    const scope = phrase(target || claim);
    const mentioned = bullets.filter(({ label }) => label.split(' · ').slice(1).some((part) => {
      const alias = phrase(part).trim();
      return alias.length > 2 && !alias.split(' ').every((word) => CALENDAR_WORD.test(word)) &&
        scope.includes(` ${alias} `);
    }));
    const labels = new Set(mentioned.map(({ label }) => label));
    if (target || labels.size) return labels.size === 1 && labels.has(slot.label);
    return bullets.length === 1 || (slot.label.includes(' · ') && bullets.every(({ label }) => label === slot.label));
  }) : statements;
  return context.map(({ claim }) => claim);
}

export class ResumeEditRejected extends Error {
  constructor(message) {
    super(message);
    this.code = 'RESUME_EDITS_REJECTED';
  }
}

export function applyResumeEdits({
  baseTex, projectedTex = baseTex, payload, evidenceTex = baseTex, userEvidence = '', jobDescription = '',
  companyName = '', preserveJobEvidence = false, restorePrivateText = (text) => text,
}) {
  const base = extractLatexSlots(baseTex).slots;
  const projected = extractLatexSlots(projectedTex).slots;
  if (base.length !== projected.length || base.some((slot, index) =>
    slot.id !== projected[index].id || slot.kind !== projected[index].kind)) {
    throw new Error('The private source and editable view no longer have matching resume fields.');
  }

  const protectedSlots = preserveJobEvidence ? protectedJobEvidence(baseTex, { companyName, jobDescription }) : new Map();
  const byId = new Map(base.map((slot) => [slot.id, slot]));
  const projectedById = new Map(projected.map((slot) => [slot.id, slot]));
  const bullets = base.filter(({ kind }) => kind === 'bullet');
  const clauses = resumeRequestClauses(userEvidence);
  const statements = userStatements(userEvidence);
  const overviewTarget = overviewEvidenceTarget(clauses, baseTex);
  const onlyOverview = clauses.length === 1 && Boolean(overviewTarget.facts?.length);
  const originalSlots = extractLatexSlots(evidenceTex).slots;
  const evidence = new Map(originalSlots.map((slot) => [slot.id, slot]));
  const full = sanitizeLatexCommands(payload?.tailoredLatex);
  let updates = Array.isArray(payload?.slots) ? payload.slots : null;
  const usedFullFallback = Boolean(full && !updates?.length);
  if (usedFullFallback) {
    updates = extractCompatibleSlotUpdates(projectedTex, full);
    if (!updates) {
      throw new ResumeEditRejected('The model changed the resume structure. Ask it to revise the wording of an existing section or bullet instead. No changes were saved.');
    }
  }
  if (!updates) throw new ResumeEditRejected('The model returned no usable targeted resume edits. Name the section or bullet you want to revise. No changes were saved.');

  const missing = (Array.isArray(payload?.missingKeywords) ? payload.missingKeywords : [])
    .filter((entry) => typeof entry === 'string').slice(0, 40)
    .map(phrase).filter((entry) => entry.length > 2);
  const jobTerms = jobRequirementTerms(jobDescription);
  const highSignalJobTerms = new Set(technicalTerms(jobDescription).filter(highSignalTerm).map((term) => term.toLowerCase()));
  const candidateEvidence = [
    ...base.map(({ content }) => content), ...originalSlots.map(({ content }) => content),
    extractLockedQualifications(evidenceTex),
  ];
  const skippedIds = new Set();
  const rejectedReasons = new Set();
  const accepted = [];
  for (const item of updates) {
    const id = String(item?.id || '').trim();
    const before = byId.get(id);
    const draft = sanitizeLatexCommands(item?.latex);
    const expectedTokens = privateValueTokens(projectedById.get(id)?.content);
    const suppliedTokens = privateValueTokens(draft);
    if (expectedTokens.length !== suppliedTokens.length ||
        expectedTokens.some((token, index) => token !== suppliedTokens[index])) {
      skippedIds.add(id);
      rejectedReasons.add('private');
      continue;
    }
    const proposed = restorePrivateText(draft);
    const source = evidence.get(id);
    const overview = before && isResumeOverviewSection(before.label.split(' · ')[0]);
    const target = overviewTarget.section;
    const targetMatches = before && target && before.start >= target.bodyStart && before.end <= target.bodyEnd;
    if (onlyOverview && !targetMatches) {
      skippedIds.add(id);
      rejectedReasons.add('target');
      continue;
    }
    const userSupport = overviewTarget.requested
      ? (targetMatches ? [...scopedUserStatements(statements, null, bullets), ...overviewTarget.facts] : [])
      : scopedUserStatements(statements, before, bullets);
    const support = [
      before?.content || '',
      source?.label === before?.label ? source?.content || '' : '',
      ...userSupport,
    ];
    if (overview || before?.kind === 'skills') support.push(...candidateEvidence);
    const supportedNumbers = new Set(support.flatMap((text) => [...numericClaims(text)]));
    const unsupportedNumber = [...numericClaims(proposed)].some((claim) =>
      !supportedNumbers.has(claim) && !(claim.startsWith('>=') && supportedNumbers.has('>' + claim.slice(2))));
    const proposedWords = phrase(proposed);
    const supportedPhrases = support.map(phrase);
    const unsupportedGap = [...missing, ...jobTerms].some((term) =>
      proposedWords.includes(term) && !supportedPhrases.some((words) => words.includes(term)));
    const supportedTerms = new Set(support.flatMap(technicalTerms).map((term) => term.toLowerCase()));
    const unsupportedJobTerm = technicalTerms(proposed).some((term) =>
      highSignalJobTerms.has(term.toLowerCase()) && !supportedTerms.has(term.toLowerCase()));
    const privatePlaceholder = before && hasNewRedactionPlaceholders(before.content, proposed);
    const invalidField = !before || !proposed || !isInlineResumeLatex(proposed);
    const unsupported = unsupportedNumber || unsupportedGap || unsupportedJobTerm;
    if (invalidField || privatePlaceholder || unsupported) {
      skippedIds.add(id);
      if (privatePlaceholder) rejectedReasons.add('private');
      if (invalidField) rejectedReasons.add('field');
      if (unsupported) rejectedReasons.add('evidence');
      continue;
    }
    if (!preservesJobEvidence(proposed, protectedSlots.get(id))) {
      skippedIds.add(id);
      rejectedReasons.add('relevant-experience');
      continue;
    }
    accepted.push({ id, latex: proposed });
  }

  const result = applyLatexSlots(baseTex, accepted);
  if (updates.length && !result.appliedCount &&
      !(rejectedReasons.size === 1 && rejectedReasons.has('relevant-experience'))) {
    if (result.skippedIds.length) rejectedReasons.add('field');
    const messages = {
      evidence: 'The proposed change included a number or skill without supporting evidence for that section. State the exact fact and which section or role it belongs to.',
      private: 'The proposed change altered a private field. Ask for a wording change to an existing bullet or section.',
      target: 'The proposed edits did not match an existing field in the requested Highlights or Summary section.',
    };
    const [reason] = rejectedReasons;
    const guidance = (rejectedReasons.size === 1 && messages[reason]) ||
      'The proposed change could not be applied to the existing text fields. Name the section or bullet and describe the change in plain text.';
    throw new ResumeEditRejected(`The model returned no usable resume edits. ${guidance} No changes were saved.`);
  }
  const changes = extractLatexSlots(result.latex).slots.flatMap(({ id, kind, label, content }) => {
    const original = byId.get(id);
    if (!original || original.content === content) return [];
    if (kind === 'skills') return ['Updated the skills section.'];
    if (kind === 'intro') return ['Updated the resume summary.'];
    return [`Updated a bullet in ${label.split(' · ').slice(0, 2).join(' · ')}.`];
  });
  return {
    ...result, usedFullFallback,
    changes: [...new Set(changes)],
    skippedIds: [...new Set([...skippedIds, ...result.skippedIds])],
  };
}

function escapeLatexText(value) {
  return value.replace(/[&%#_$]/g, '\\$&');
}

function unquote(value) {
  const text = value.trim();
  return text.replace(/^["'“”\x60]|["'“”\x60]$/g, '').trim();
}

function replaceRange(source, start, end, replacement) {
  return source.slice(0, start) + replacement + source.slice(end);
}

function renameSection(baseTex, { from, to }) {
  from = unquote(from);
  to = unquote(to);
  if (!from || !to || /[\\{}[\]\r\n]/.test(from + to)) {
    throw new Error('Specify a plain section name for the rename.');
  }
  const matches = resumeSections(baseTex).filter(({ title }) => title.toLowerCase() === from.toLowerCase());
  if (matches.length !== 1) throw new Error('The requested section could not be identified unambiguously.');
  const { titleStart, titleEnd } = matches[0];
  return {
    latex: replaceRange(baseTex, titleStart, titleEnd, escapeLatexText(to)),
    changeSummary: ['Renamed the requested section.'],
  };
}

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth'];

function removeBullet(baseTex, ordinal) {
  const bullets = visibleResumeBulletStarts(baseTex);
  const index = ordinal === 'last' ? bullets.at(-1) : bullets[ORDINAL.indexOf(ordinal)];
  const target = extractLatexSlots(baseTex).slots.find(({ kind, itemStart }) => kind === 'bullet' && itemStart === index);
  if (!target) throw new Error('The requested bullet is unavailable or belongs to a protected section.');
  return {
    latex: replaceRange(baseTex, target.itemStart, target.itemEnd, ''),
    changeSummary: ['Removed the requested bullet.'],
  };
}

function contactHeader(baseTex) {
  const visible = stripLatexComments(baseTex, { maskLiterals: true });
  const { start } = resumeDocumentRange(baseTex, visible);
  const firstSection = resumeSections(baseTex, visible)[0];
  if (!firstSection) throw new Error('The contact header could not be identified unambiguously.');
  return { start, header: visible.slice(start, firstSection.headerStart) };
}

function correctEmail(baseTex, { from = '', to }) {
  const email = /^[\w.!+#%&'=-]+@[\w-]+(?:\.[\w-]+)+$/i;
  const next = unquote(to);
  const old = unquote(from).toLowerCase();
  if (!email.test(next) || (old && !email.test(old))) {
    throw new Error('Specify a valid email address for the requested correction.');
  }

  const { start, header } = contactHeader(baseTex);
  const addresses = /(?:\\[%_&#$]|[A-Z0-9.!+#%&'=_-])+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi;
  const matches = [...header.matchAll(addresses)]
    .filter((match) => !/https?:\/\/[^\s{}]*$/i.test(header.slice(0, match.index)))
    .map((match) => ({
      start: start + match.index,
      end: start + match.index + match[0].length,
      address: match[0].replace(/\\([%_&#$])/g, '$1').toLowerCase(),
    }))
    .filter(({ address }) => !old || address === old);
  if (new Set(matches.map(({ address }) => address)).size !== 1) {
    throw new Error('The current email address could not be identified unambiguously in the contact header.');
  }
  let latex = baseTex;
  for (const match of matches.reverse()) {
    latex = replaceRange(latex, match.start, match.end, escapeLatexText(next));
  }
  return { latex, changeSummary: ['Updated the contact email.'] };
}

function correctHeaderValue(baseTex, { from, to }, type) {
  const old = unquote(from);
  const next = unquote(to);
  const validName = (value) => /^[\p{L}\p{M}][\p{L}\p{M} .'’\-]{0,100}$/u.test(value);
  const validPhone = (value) => /^\+?[\d(][\d ().-]+$/.test(value) &&
    /^\d{7,15}$/.test(value.replace(/\D/g, ''));
  const valid = type === 'name' ? validName : validPhone;
  if (!valid(old) || !valid(next)) throw new Error('Enter the current and replacement contact value as plain text.');

  const { start, header } = contactHeader(baseTex);
  const escaped = old.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const boundary = type === 'name' ? '\\p{L}\\p{M}' : '\\d+';
  const pattern = new RegExp('(?<![' + boundary + '])' + escaped + '(?![' + boundary + '])', 'gu');
  const matches = [...header.matchAll(pattern)]
    .filter((match) => !/https?:\/\/[^\s{}]*$/i.test(header.slice(0, match.index)));
  if (matches.length !== 1) throw new Error('The current contact value could not be identified uniquely in the contact header.');
  const offset = start + matches[0].index;
  return {
    latex: replaceRange(baseTex, offset, offset + old.length, escapeLatexText(next)),
    changeSummary: [type === 'name' ? 'Updated the contact name.' : 'Updated the contact phone number.'],
  };
}

export function applyAuthorizedResumeEdit(baseTex, instruction) {
  const request = String(instruction || '').trim().replace(/[.!?]$/, '');
  const section = request.match(/^rename (?:the )?(?<from>.+?) section to (?<to>.+)$/i);
  if (section) return renameSection(baseTex, section.groups);
  const bullet = request.match(/^(?:remove|delete|drop) (?:the )?(first|second|third|fourth|fifth|last) bullet$/i);
  if (bullet) return removeBullet(baseTex, bullet[1].toLowerCase());
  const email = request.match(/^(?:change|update|correct|set) (?:my |the )?(?:contact )?e-?mail(?: address)?(?: from (?<from>.+?))? to (?<to>.+)$/i);
  if (email) return correctEmail(baseTex, email.groups);
  const header = request.match(/^(?:change|update|correct) (?:my |the )?(?<field>(?:full )?name|(?:phone|mobile)(?: number)?) from (?<from>.+?) to (?<to>.+)$/i);
  if (header) return correctHeaderValue(baseTex, header.groups, /name$/i.test(header.groups.field) ? 'name' : 'phone');
  return null;
}

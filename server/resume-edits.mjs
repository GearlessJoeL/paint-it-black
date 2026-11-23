import {
  applyLatexSlots,
  extractCompatibleSlotUpdates,
  extractLatexSlots,
  extractLockedQualifications,
  hasNewRedactionPlaceholders,
  isInlineResumeLatex,
  resumeDocumentRange,
  resumeSections,
  sanitizeLatexCommands,
} from './latex-slots.mjs';
import { stripLatexComments } from './latex-comments.mjs';

function plainWords(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/\\[a-z@]+/g, ' ')
    .replace(/\\([^a-z])/g, '$1');
}

function phrase(text) {
  // Retain symbols that distinguish names such as C, C++ and C#.
  return ' ' + (plainWords(text).match(/[\p{L}\p{N}+#]+/gu) || []).join(' ') + ' ';
}

function numericClaims(text) {
  const claims = new Set();
  const numbers = /(?<![\p{L}\p{N}])([$€£¥])?([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?)(?:\s*(%|percent\b|seconds?\b|secs?\b|minutes?\b|mins?\b|hours?\b|hrs?\b|days?\b|weeks?\b|months?\b|years?\b))?/gu;
  for (const [, currency, raw, suffix] of plainWords(text).matchAll(numbers)) {
    const amount = raw.replace(/,(?=\d{3}(?:[,.]|$))/g, '').replace(',', '.');
    const unit = suffix?.replace(/^percent$/, '%').replace(/^secs?$/, 'second').replace(/^mins?$/, 'minute')
      .replace(/^hrs?$/, 'hour').replace(/s$/, '') || '';
    claims.add((currency || '') + Number(amount) + unit);
  }
  return claims;
}

function technicalTerms(text) {
  return Array.from(String(text ?? '').normalize('NFKC')
    .replace(/\\[A-Za-z@]+/g, ' ').matchAll(/\.[A-Za-z]{2,}|[A-Za-z][A-Za-z0-9]*(?:\+\+|#)?/g), ([term]) => term);
}

function highSignalTerm(term) {
  return /^\.|(?:\+\+|#)$|[a-z][A-Z]|^[A-Z][A-Z\d]{1,5}s?$/.test(term);
}

export function applyResumeEdits({
  baseTex, projectedTex = baseTex, payload, evidenceTex = baseTex, userEvidence = '', jobDescription = '',
}) {
  const base = extractLatexSlots(baseTex).slots;
  const projected = extractLatexSlots(projectedTex).slots;
  if (base.length !== projected.length || base.some((slot, index) =>
    slot.id !== projected[index].id || slot.kind !== projected[index].kind)) {
    throw new Error('The private source and editable view no longer have matching resume fields.');
  }

  const byId = new Map(base.map((slot) => [slot.id, slot]));
  const originalSlots = extractLatexSlots(evidenceTex).slots;
  const evidence = new Map(originalSlots.map((slot) => [slot.id, slot]));
  const full = sanitizeLatexCommands(payload?.tailoredLatex);
  let updates = Array.isArray(payload?.slots) ? payload.slots : null;
  const usedFullFallback = Boolean(full && !updates?.length);
  if (usedFullFallback) {
    updates = extractCompatibleSlotUpdates(projectedTex, full);
    if (!updates) {
      throw new Error('The model changed the resume structure instead of editing the available text fields.');
    }
  }
  if (!updates) throw new Error('The model returned no usable targeted resume edits.');

  const missing = (Array.isArray(payload?.missingKeywords) ? payload.missingKeywords : [])
    .filter((entry) => typeof entry === 'string').slice(0, 40)
    .map(phrase).filter((entry) => entry.length > 2);
  const jobTerms = new Set(technicalTerms(jobDescription).filter(highSignalTerm).map((term) => term.toLowerCase()));
  const candidateEvidence = [
    ...base.map(({ content }) => content), ...originalSlots.map(({ content }) => content),
    extractLockedQualifications(evidenceTex),
  ];
  const skippedIds = new Set();
  const accepted = [];
  for (const item of updates) {
    const id = String(item?.id || '').trim();
    const before = byId.get(id);
    const proposed = sanitizeLatexCommands(item?.latex);
    const source = evidence.get(id);
    const support = [
      before?.content || '',
      source?.label === before?.label ? source?.content || '' : '',
      userEvidence,
    ];
    if (before?.kind === 'intro' || before?.kind === 'skills') support.push(...candidateEvidence);
    const supportedNumbers = new Set(support.flatMap((text) => [...numericClaims(text)]));
    const unsupportedNumber = [...numericClaims(proposed)].some((claim) => !supportedNumbers.has(claim));
    const proposedWords = phrase(proposed);
    const unsupportedGap = missing.some((term) => proposedWords.includes(term) && !support.some((text) => phrase(text).includes(term)));
    const supportedTerms = new Set(support.flatMap(technicalTerms).map((term) => term.toLowerCase()));
    const unsupportedJobTerm = technicalTerms(proposed).filter(highSignalTerm).some((term) => {
      const normalized = term.toLowerCase();
      return jobTerms.has(normalized) && !supportedTerms.has(normalized);
    });
    if (!before || !proposed || !isInlineResumeLatex(proposed) || hasNewRedactionPlaceholders(before.content, proposed) ||
        unsupportedNumber || unsupportedGap || unsupportedJobTerm) {
      skippedIds.add(id);
      continue;
    }
    accepted.push({ id, latex: proposed });
  }

  const result = applyLatexSlots(baseTex, accepted);
  if (updates.length && !result.appliedCount) {
    throw new Error('The model returned no usable resume edits. Protected, redacted, or unsupported details were skipped.');
  }
  return { ...result, usedFullFallback, skippedIds: [...new Set([...skippedIds, ...result.skippedIds])] };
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
  const visible = stripLatexComments(baseTex, { maskLiterals: true });
  const { start, end } = resumeDocumentRange(baseTex, visible);
  // Count the original visible bullets, including protected bullets, so
  // "first" cannot inadvertently remove the first eligible but different item.
  const commands = /\\([A-Za-z@_]+|.)/gs;
  commands.lastIndex = start;
  const bullets = [];
  let match;
  while ((match = commands.exec(visible)) && match.index < end) {
    if (match[1] === 'item' || match[1] === 'resumeItem') bullets.push(match.index);
  }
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

import { findMatchingBrace, templateCommands } from './latex-template-macros.mjs';
import { stripLatexComments } from './latex-comments.mjs';
import { isReferenceSectionTitle } from './resume-privacy.mjs';

export { findMatchingBrace };

const QUALIFICATION_SECTION_RE =
  /^(?:education|academic background|publications?|awards?|honors?|honours?|certifications?|licenses?|qualifications?|formation|etudes|diplomes|certificats?|publicaciones?|educacion|formacion(?: academica)?|certificaciones?|学历|教育|教育经历|证书|資格|学歴)$/u;
const SKILLS_SECTION_RE =
  /^(?:(?:(?:technical|core|professional|relevant) )?skills(?: (?:and|&) tools)?|tools (?:and|&) skills|competencies|competences(?: techniques| et outils)?|habilidades(?: tecnicas| y herramientas)?|competencias|技能(?:与工具)?|專業技能|专业技能|スキル)$/u;
const SUMMARY_SECTION_RE =
  /^(?:summary|(?:professional |career )profile|professional summary|profile summary|summary of qualifications|(?:professional |career |qualifications? )?highlights(?: of qualifications)?|objective|career objective|profil|resume professionnel|perfil|resumen profesional|个人简介|個人簡介|职业概述|概要)$/u;
const FIELD_WORK_RE = /^(?:[\p{L}-]+ ){0,3}work$/u;
const EDITABLE_BULLET_SECTIONS = [
  /^(?:(?:(?:work|professional|relevant|research|clinical|teaching|volunteer|leadership|engineering|software) )?experience|employment(?: history)?|work history|career history)$/u,
  /^(?:(?:selected|relevant|professional|academic|personal) )?projects?$/u,
  /^(?:achievements|accomplishments)$/u,
  /^(?:volunteering|volunteer work|community involvement|community service|leadership|activities|extracurricular activities)$/u,
  /^(?:experiences?(?: professionnelles?)?|projets?|benevolat|experiencia(?: laboral| profesional)?|proyectos?|voluntariado)$/u,
  /^(?:工作经历|工作經歷|工作经验|工作經驗|项目经历|項目經歷|志愿服务|志願服務|職歴|職務経歴|プロジェクト)$/u,
];
const REDACTION_PLACEHOLDER_RE = /\[(?:PERSON_NAME|EMAIL(?:_ADDRESS)?|ADDRESS|PHONE(?:_NUMBER)?|SSN|CREDIT_CARD|IP_ADDRESS|REDACTED)\]|PBPRIVATE(?:\d+|HEADER|REFERENCES)END/gi;
const INLINE_LATEX_COMMAND_RE =
  /^(?:text(?:bf|md|it|sl|up|sc|normal|tt|sf|rm|superscript|subscript|endash|emdash|bullet|backslash|bar|asciitilde|asciicircum)|emph|underline|textrightarrow|LaTeX|TeX|ldots|dots|times|sim|approx|pm|geq?|leq?|newline|nobreakspace)$/;

export function hasNewRedactionPlaceholders(original, proposed) {
  const counts = new Map();
  for (const placeholder of original.replaceAll('\\_', '_').match(REDACTION_PLACEHOLDER_RE) || []) {
    const token = placeholder.toUpperCase();
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  for (const placeholder of proposed.replaceAll('\\_', '_').match(REDACTION_PLACEHOLDER_RE) || []) {
    const token = placeholder.toUpperCase();
    const remaining = counts.get(token) || 0;
    if (remaining === 0) return true;
    counts.set(token, remaining - 1);
  }
  return false;
}

/**
 * Fix accidental double-escaped LaTeX commands from JSON output (e.g. `\\textbf` -> `\textbf`, `\%` kept valid)
 * while preserving genuine LaTeX line breaks (`\\` followed by whitespace/newline/bracket).
 */
export function sanitizeLatexCommands(raw) {
  let tex = String(raw || '').trim();
  const fence = tex.match(/^```(?:latex|tex)?\s*([\s\S]*?)\s*```$/i);
  if (fence) {
    tex = fence[1].trim();
  }
  return tex.replace(/\\\\(?=[a-zA-Z%&$#_])/g, '\\');
}

export function hasBalancedLatexBraces(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '%') {
      const nl = text.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function normalizedSectionTitle(title) {
  return title
    .replace(/\\(?:textbf|textit|emph|textsc|textnormal|MakeUppercase|MakeLowercase)\b/g, '')
    .replace(/[{}]/g, '')
    .replace(/\\&/g, '&')
    .replace(/\s*\(\d{4}(?:\s*(?:--?|[–—])\s*\d{4})?\)\s*$/, '')
    .normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isResumeOverviewSection(title) {
  return SUMMARY_SECTION_RE.test(normalizedSectionTitle(title));
}

function linkTargets(text) {
  const targets = [];
  const commands = /(?<!\\)\\(href|url)(?![A-Za-z@_])/g;
  for (const match of text.matchAll(commands)) {
    const targetStart = match.index + match[0].length + text.slice(match.index + match[0].length).match(/^\s*/)[0].length;
    const targetEnd = findMatchingBrace(text, targetStart);
    if (targetEnd < 0) return null;
    const target = text.slice(targetStart + 1, targetEnd).trim();
    const address = target.replace(/\\([%&#_$])/g, '$1');
    const webAddress = /^(?:https?:\/\/[^\s\\{}]+|mailto:[^\s\\{}]+|PBPRIVATE\d+END)$/i;
    const bareDomain = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#][^\s\\{}]*)?$/i;
    if (!webAddress.test(address) && !bareDomain.test(address)) return null;
    if (match[1] === 'href') {
      const labelStart = targetEnd + 1 + text.slice(targetEnd + 1).match(/^\s*/)[0].length;
      if (findMatchingBrace(text, labelStart) < 0) return null;
    }
    targets.push(match[1] + ':' + target);
  }
  return targets;
}

function preservesLinkTargets(before, after) {
  const original = linkTargets(before);
  const proposed = linkTargets(after);
  return original && proposed && original.length === proposed.length && original.every((link, index) => link === proposed[index]);
}

export function isInlineResumeLatex(text) {
  if (/\^\^|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) || stripLatexComments(text) !== text) return false;
  for (const [, command] of text.matchAll(/\\([A-Za-z@_]+|.)/gs)) {
    if (command === 'href' || command === 'url') continue;
    if (!INLINE_LATEX_COMMAND_RE.test(command) && !/^[%&#_$}{~\- \\,.!:`'"^=]$/.test(command)) return false;
  }
  return hasBalancedLatexBraces(text) && Boolean(linkTargets(text));
}

export function resumeDocumentRange(tex, visible = stripLatexComments(tex, { maskLiterals: true })) {
  const begin = visible.match(/\\begin\s*\{document\}/);
  const start = begin ? begin.index + begin[0].length : 0;
  const end = visible.slice(start).search(/\\end\s*\{document\}/);
  return { start, end: end === -1 ? tex.length : start + end };
}

export function resumeSections(tex, visible = stripLatexComments(tex, { maskLiterals: true })) {
  const custom = templateCommands(visible);
  // A styled name or employer can look like a heading. Require evidence of
  // section use, then keep *all* its headings as boundaries, even unknown ones.
  const headingCommands = new Set();
  for (const { command, title } of custom.sections) {
    const label = normalizedSectionTitle(title);
    if (isReferenceSectionTitle(title) || /^(?:contact|personal)(?: details| information)?:?$/.test(label) ||
        [QUALIFICATION_SECTION_RE, SKILLS_SECTION_RE, SUMMARY_SECTION_RE, FIELD_WORK_RE, ...EDITABLE_BULLET_SECTIONS]
          .some((pattern) => pattern.test(label))) headingCommands.add(command);
  }
  const sections = custom.sections.filter(({ command }) => headingCommands.has(command));
  const document = resumeDocumentRange(tex, visible);
  const re = /(?<!\\)\\(?:(?:section\*?|rSection|resumeSection)\s*(?:\[[^\]\n]*]\s*)?|begin\s*\{\s*(rSection|resumeSection)\s*\}\s*)\{/g;
  re.lastIndex = document.start;
  let match;
  while ((match = re.exec(visible)) !== null && match.index < document.end) {
    const braceStart = match.index + match[0].length - 1;
    const braceEnd = findMatchingBrace(visible, braceStart);
    if (braceEnd === -1 || braceEnd >= document.end) continue;
    const wrapper = match[1];
    let scopeEnd = document.end;
    let wrapperEnd;
    if (match[1]) {
      const bounds = /(?<!\\)\\(begin|end)\s*\{\s*(rSection|resumeSection)\s*\}/g;
      bounds.lastIndex = braceEnd + 1;
      let depth = 1;
      scopeEnd = braceEnd + 1; // An unmatched wrapper has no editable body.
      for (let bound; (bound = bounds.exec(visible)) && bound.index < document.end;) {
        if (bound[2] !== match[1]) continue;
        depth += bound[1] === 'begin' ? 1 : -1;
        if (depth === 0) {
          scopeEnd = bound.index;
          wrapperEnd = bounds.lastIndex;
          break;
        }
      }
    }
    sections.push({
      title: visible.slice(braceStart + 1, braceEnd).trim(),
      titleStart: braceStart + 1,
      titleEnd: braceEnd,
      headerStart: match.index,
      bodyStart: braceEnd + 1,
      scopeEnd,
      ...(wrapper && { wrapper, wrapperEnd }),
    });
    re.lastIndex = braceEnd + 1;
  }
  sections.sort((a, b) => a.headerStart - b.headerStart);
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    const enclosing = sections.slice(0, i).filter(({ bodyStart, scopeEnd }) => bodyStart <= section.headerStart && scopeEnd > section.headerStart);
    section.bodyEnd = Math.min(section.scopeEnd, sections[i + 1]?.headerStart ?? document.end, ...enclosing.map(({ scopeEnd }) => scopeEnd));
    const customRoles = custom.roles.filter(({ start, end }) => start >= section.bodyStart && end <= section.bodyEnd);
    const customBullets = custom.bullets.filter(({ itemStart, itemEnd }) => itemStart >= section.bodyStart && itemEnd <= section.bodyEnd);
    if (customRoles.length) section.customRoles = customRoles;
    if (customBullets.length) section.customBullets = customBullets;
  }
  return sections;
}

// Give the model access to fixed qualifications without making them editable.
// References and the contact header are unnecessary for matching a job.
export function extractLockedQualifications(tex = '') {
  const visible = stripLatexComments(tex, { maskLiterals: true });
  return resumeSections(tex, visible)
    .filter(({ title }) => !isReferenceSectionTitle(title) && QUALIFICATION_SECTION_RE.test(normalizedSectionTitle(title)))
    .map(({ headerStart, bodyEnd }) => visible.slice(headerStart, bodyEnd).trim())
    .join('\n\n')
    .slice(0, 4_000);
}

function findPrecedingSubheadingLabel(visible, section, offset) {
  const custom = section.customRoles?.findLast(({ start }) => start < offset);
  const prefix = visible.slice(custom?.end ?? section.bodyStart, offset);
  const re = /\\(resumeSubheading(?:Large)?|resumeProjectHeading)\s*\{/g;
  let lastLabel = custom?.args.filter(Boolean).join(' · ') ?? '';
  let m;
  while ((m = re.exec(prefix)) !== null) {
    // Most templates put the name, date, and role in the first three arguments.
    const argCount = m[1] === 'resumeProjectHeading' ? 2 : 3;
    const args = [];
    let open = re.lastIndex - 1;
    for (let i = 0; i < argCount; i += 1) {
      const close = findMatchingBrace(prefix, open);
      if (close === -1) break;
      args.push(prefix.slice(open + 1, close).replace(/\s+/g, ' ').trim());
      const whitespace = prefix.slice(close + 1).match(/^\s*/)[0];
      open = close + 1 + whitespace.length;
    }
    if (args.length) lastLabel = args.filter(Boolean).join(' · ');
  }
  return lastLabel;
}

function trimmedRange(text, start, end) {
  const part = text.slice(start, end);
  return {
    start: start + part.length - part.trimStart().length,
    end: start + part.trimEnd().length,
  };
}

// A de-emphasized passage is still editable. Keep the formatting outside
// the editable range without authorizing new commands in proposed updates.
export const SOFTEN_OPEN = '\\begingroup\\footnotesize{}';
export const SOFTEN_CLOSE = '\\endgroup';

export function innerTextRange(source, start, end) {
  if (source.startsWith(SOFTEN_OPEN, start) && source.endsWith(SOFTEN_CLOSE, end) &&
      end - start > SOFTEN_OPEN.length + SOFTEN_CLOSE.length) {
    return { start: start + SOFTEN_OPEN.length, end: end - SOFTEN_CLOSE.length, softened: true };
  }
  return { start, end };
}

function plainListItems(body, offset) {
  const items = [];
  const lists = [];
  const tokens = /(?<!\\)\\(?:begin\s*\{([\w*]+)\}|end\s*\{([\w*]+)\}|(?:(?:small|footnotesize|scriptsize)\s*\{\s*\\)?item\b(\s*\[[^\]\n]*])?)/g;
  let match;
  let pending;
  const close = (end) => {
    if (!pending) return;
    const range = trimmedRange(body, pending.start, end);
    const groupEnd = findMatchingBrace(body, range.start);
    const braced = groupEnd >= 0 && groupEnd < range.end && /^\s*}*\s*$/.test(body.slice(groupEnd + 1, range.end));
    const start = braced ? range.start + 1 : range.start;
    const contentEnd = braced ? groupEnd : range.end;
    const inner = innerTextRange(body, start, contentEnd);
    const content = body.slice(inner.start, inner.end).trim();
    // In custom templates the first item can be a role heading before a
    // nested list. Protect date-only and formatted heading lines while still
    // allowing narrative achievements that mention a year.
    if (content && !isDatedHeading(content) && isInlineResumeLatex(content)) {
      items.push({
        start: offset + start, end: offset + contentEnd,
        itemStart: offset + pending.itemStart, itemEnd: offset + (braced ? groupEnd + 1 : range.end),
        braced,
      });
    }
    pending = null;
  };
  while ((match = tokens.exec(body))) {
    const [, begin, end, label] = match;
    if (begin) {
      pending = null; // A parent item with a nested block is a structural entry.
      lists.push(begin);
    } else if (end) {
      if (lists.at(-1) !== end) return items;
      close(match.index);
      lists.pop();
    } else if (['itemize', 'enumerate'].includes(lists.at(-1))) {
      close(match.index);
      if (!label) pending = { start: tokens.lastIndex, itemStart: match.index + match[0].indexOf('\\item') };
    }
  }
  return items;
}

function isDatedHeading(content) {
  const year = '(?:19|20)\\d{2}(?:[./-]\\d{1,2})?';
  const range = '\\s*(?:--?|[–—])\\s*(?:' + year + '|present|current|now)';
  const dates = year + '(?:' + range + ')?';
  const dateLine = new RegExp('^\\(?\\s*' + dates + '\\s*\\)?$', 'i');
  const parenthesizedRange = new RegExp('\\(\\s*' + year + range + '\\s*\\)\\s*$', 'i');
  if (dateLine.test(content) || parenthesizedRange.test(content) || /\\hfill\b/.test(content)) return true;
  return /^\\(?:textbf|textsc|textit|emph)\s*\{/.test(content) &&
    (new RegExp('(?:^|[\\s(])' + dates + '\\)?\\s*$', 'i').test(content) || /\\\\/.test(content));
}

export function visibleResumeBulletStarts(tex) {
  const visible = stripLatexComments(tex, { maskLiterals: true });
  const { start, end } = resumeDocumentRange(tex, visible);
  const sections = resumeSections(tex, visible);
  const skills = sections.filter(({ title }) => SKILLS_SECTION_RE.test(normalizedSectionTitle(title)));
  const commands = /\\(?:[A-Za-z@_]+|.)/gs;
  commands.lastIndex = start;
  const bullets = sections.flatMap((section) =>
    skills.includes(section) ? [] : (section.customBullets || []).map(({ itemStart }) => itemStart));
  for (let match; (match = commands.exec(visible)) && match.index < end;) {
    if (match[0] !== '\\item' && match[0] !== '\\resumeItem') continue;
    if (skills.some(({ bodyStart, bodyEnd }) => match.index >= bodyStart && match.index < bodyEnd)) continue;
    if (match[0] === '\\item' && /^\s*\[\s*\]/.test(visible.slice(commands.lastIndex))) continue;
    bullets.push(match.index);
  }
  return bullets.sort((a, b) => a - b);
}

/**
 * Parse a LaTeX master/draft into deterministic editable slots:
 * - `INTRO` for a plain summary in a recognized section.
 * - `B1..Bn` for \resumeItem or uncomplicated \item bullets in editable sections.
 * - `SKILLS`, `SKILLS2`, ... for editable skills items or section bodies.
 */
export function extractLatexSlots(tex, { includeOtherBullets = false } = {}) {
  const source = String(tex || '');
  if (!source) return { slots: [], hasSlots: false };

  const slots = [];
  const visible = stripLatexComments(source, { maskLiterals: true });
  const sections = resumeSections(source, visible);

  let bulletCounter = 0;
  let skillsCounter = 0;
  const appendSkills = (slot) => {
    skillsCounter += 1;
    slots.push({ id: skillsCounter === 1 ? 'SKILLS' : 'SKILLS' + skillsCounter, kind: 'skills', ...slot });
  };

  for (const sec of sections) {
    if (isReferenceSectionTitle(sec.title)) continue;
    const title = normalizedSectionTitle(sec.title);
    const skills = SKILLS_SECTION_RE.test(title);
    const summary = SUMMARY_SECTION_RE.test(title);
    // A field-specific work heading needs a dated entry before any of its
    // content can be treated as employment history.
    const requiresDatedRole = !includeOtherBullets && !skills && !summary && !EDITABLE_BULLET_SECTIONS.some((pattern) => pattern.test(title));
    if (requiresDatedRole && (!FIELD_WORK_RE.test(title) || !sec.customRoles)) continue;

    const body = visible.slice(sec.bodyStart, sec.bodyEnd);
    const items = plainListItems(body, sec.bodyStart);
    for (const item of sec.customBullets || []) {
      if (!isDatedHeading(visible.slice(item.start, item.end).trim())) items.push(item);
    }

    if (skills) {
      // Support direct braced skill items in template-specific list wrappers.
      for (const itemMatch of body.matchAll(/(?<!\\)\\item\s*\{/g)) {
        const itemStart = sec.bodyStart + itemMatch.index;
        if (items.some((item) => item.itemStart === itemStart)) continue;
        const openAbs = sec.bodyStart + itemMatch.index + itemMatch[0].length - 1;
        const closeAbs = findMatchingBrace(visible, openAbs);
        if (closeAbs !== -1 && closeAbs <= sec.bodyEnd) {
          items.push({ start: openAbs + 1, end: closeAbs, itemStart, itemEnd: closeAbs + 1, braced: true });
        }
      }
    }

    const itemRe = /\\resumeItem\s*\{/g;
    let m;
    while ((m = itemRe.exec(body)) !== null) {
      const openAbs = sec.bodyStart + m.index + m[0].length - 1;
      const closeAbs = findMatchingBrace(visible, openAbs);
      if (closeAbs === -1 || closeAbs > sec.bodyEnd) continue;
      items.push({ start: openAbs + 1, end: closeAbs, itemStart: sec.bodyStart + m.index, itemEnd: closeAbs + 1 });
      itemRe.lastIndex = closeAbs - sec.bodyStart + 1;
    }
    if (!items.length && (skills || (summary && !slots.some(({ id }) => id === 'INTRO')))) {
      const trimmed = trimmedRange(visible, sec.bodyStart, sec.bodyEnd);
      const range = innerTextRange(source, trimmed.start, trimmed.end);
      const content = source.slice(range.start, range.end);
      if (content && isInlineResumeLatex(content)) {
        const slot = { label: sec.title, content, ...range };
        if (skills) appendSkills(slot);
        else slots.push({ id: 'INTRO', kind: 'intro', ...slot });
      }
    }
    for (const rawItem of items.sort((a, b) => a.start - b.start)) {
      const item = { ...rawItem, ...innerTextRange(source, rawItem.start, rawItem.end) };
      if (requiresDatedRole && !sec.customRoles.findLast(({ start }) => start < item.itemStart)?.args.length) continue;
      const content = source.slice(item.start, item.end).trim();
      if (!content || !isInlineResumeLatex(content)) continue;
      if (skills) {
        appendSkills({ label: sec.title, content, ...item, bracedSkills: item.braced });
        continue;
      }
      bulletCounter += 1;
      const subLabel = findPrecedingSubheadingLabel(visible, sec, item.itemStart);
      slots.push({
        id: `B${bulletCounter}`,
        label: subLabel ? `${sec.title} · ${subLabel}` : sec.title,
        kind: 'bullet',
        content,
        ...item,
      });
    }
  }

  return {
    slots,
    hasSlots: slots.length > 0,
  };
}

// Accept prose from a provider's unsolicited full document only when we can map
// every editable field back to the same entry in the original template.
export function extractCompatibleSlotUpdates(baseTex, proposedTex) {
  const { slots: base } = extractLatexSlots(baseTex);
  const { slots: proposed } = extractLatexSlots(proposedTex);
  if (!base.length || base.length !== proposed.length || base.some((slot, index) =>
    slot.id !== proposed[index].id || slot.kind !== proposed[index].kind || slot.label !== proposed[index].label)) {
    return null;
  }
  return proposed.flatMap((slot, index) => slot.content === base[index].content
    ? []
    : [{ id: slot.id, latex: slot.content }]);
}

/**
 * Apply slot replacements cleanly back onto `baseTex` without altering preamble,
 * personal header, dates, employers, Education, or Publications.
 */
export function applyLatexSlots(baseTex, slotUpdates = []) {
  const source = String(baseTex || '');
  const { slots } = extractLatexSlots(source);
  const byId = new Map(slots.map((s) => [s.id, s]));

  const edits = [];
  const skippedIds = [];

  for (const item of Array.isArray(slotUpdates) ? slotUpdates : []) {
    const id = String(item?.id || '').trim();
    const target = byId.get(id);
    if (!target) {
      if (id) skippedIds.push(id);
      continue;
    }

    const cleaned = sanitizeLatexCommands(item?.latex);
    if (
      !cleaned ||
      cleaned.includes('\\documentclass') ||
      cleaned.includes('\\begin{document}') ||
      cleaned.includes('\\end{document}') ||
      !isInlineResumeLatex(cleaned) ||
      !preservesLinkTargets(target.content, cleaned)
    ) {
      skippedIds.push(id);
      continue;
    }

    // Preserve indentation/newline framing for multi-line SKILLS blocks
    const formatted =
      target.bracedSkills
        ? `\n    ${cleaned.replace(/\n\s*/g, '\n    ')}\n  `
        : cleaned;

    edits.push({
      id,
      start: target.start,
      end: target.end,
      replacement: formatted,
    });
  }

  // Deduplicate by slot ID (last wins) and splice from end to start
  const uniqueById = new Map(edits.map((e) => [e.id, e]));
  const sorted = [...uniqueById.values()].sort((a, b) => b.start - a.start);

  let nextTex = source;
  for (const edit of sorted) {
    nextTex = nextTex.slice(0, edit.start) + edit.replacement + nextTex.slice(edit.end);
  }

  return {
    latex: nextTex,
    appliedCount: sorted.length,
    skippedIds,
  };
}

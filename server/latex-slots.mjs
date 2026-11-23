import { stripLatexComments } from './latex-comments.mjs';

const QUALIFICATION_SECTION_RE =
  /^(?:education|academic background|publications?|awards?|honors?|honours?|certifications?|licenses?|qualifications?|formation|etudes|diplomes|certificats?|publicaciones?|educacion|formacion(?: academica)?|certificaciones?|学历|教育|教育经历|证书|資格|学歴)$/u;
const SKILLS_SECTION_RE =
  /^(?:(?:(?:technical|core|professional|relevant) )?skills|competencies|competences(?: techniques)?|habilidades(?: tecnicas)?|competencias|技能|專業技能|专业技能|スキル)$/u;
const SUMMARY_SECTION_RE =
  /^(?:summary|(?:professional |career )profile|professional summary|profile summary|summary of qualifications|highlights of qualifications|objective|career objective|profil|resume professionnel|perfil|resumen profesional|个人简介|個人簡介|职业概述|概要)$/u;
const EDITABLE_BULLET_SECTIONS = [
  /^(?:(?:(?:work|professional|relevant|research|clinical|teaching|volunteer|leadership) )?experience|employment(?: history)?|work history|career history)$/u,
  /^(?:(?:selected|relevant|professional|academic|personal) )?projects?$/u,
  /^(?:(?:professional|career|qualifications?) highlights|highlights(?: of qualifications)?|achievements|accomplishments)$/u,
  /^(?:volunteering|volunteer work|community involvement|community service|leadership|activities|extracurricular activities)$/u,
  /^(?:experiences?(?: professionnelles?)?|projets?|benevolat|experiencia(?: laboral| profesional)?|proyectos?|voluntariado)$/u,
  /^(?:工作经历|工作經歷|工作经验|工作經驗|项目经历|項目經歷|志愿服务|志願服務|職歴|職務経歴|プロジェクト)$/u,
];
const REDACTION_PLACEHOLDER_RE = /\[(?:PERSON_NAME|EMAIL(?:_ADDRESS)?|ADDRESS|PHONE(?:_NUMBER)?|SSN|CREDIT_CARD|IP_ADDRESS|REDACTED)\]|PBPRIVATE(?:\d+|HEADER|REFERENCES)END/gi;
const INLINE_LATEX_COMMAND_RE =
  /^(?:text(?:bf|md|it|sl|up|sc|normal|tt|sf|rm|superscript|subscript|endash|emdash|bullet|backslash|bar|asciitilde|asciicircum)|emph|underline|textrightarrow|LaTeX|TeX|ldots|dots|times|sim|approx|pm|geq?|leq?|newline)$/;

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

/**
 * Find the matching closing brace `}` index for an opening `{` at `openIdx`,
 * skipping escaped braces (`\{`, `\}`) and `%` line comments.
 */
export function findMatchingBrace(text, openIdx) {
  if (text[openIdx] !== '{') return -1;
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1; // skip escaped char
      continue;
    }
    if (ch === '%') {
      const nl = text.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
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
  return title.normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isInlineResumeLatex(text) {
  if (/\^\^|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) || stripLatexComments(text) !== text) return false;
  for (const [, command] of text.matchAll(/\\([A-Za-z@_]+|.)/gs)) {
    if (!INLINE_LATEX_COMMAND_RE.test(command) && !/^[%&#_$}{~\- \\,.!:`'"^=]$/.test(command)) return false;
  }
  return hasBalancedLatexBraces(text);
}

export function resumeDocumentRange(tex, visible = stripLatexComments(tex, { maskLiterals: true })) {
  const begin = visible.match(/\\begin\s*\{document\}/);
  const start = begin ? begin.index + begin[0].length : 0;
  const end = visible.slice(start).search(/\\end\s*\{document\}/);
  return { start, end: end === -1 ? tex.length : start + end };
}

export function resumeSections(tex, visible = stripLatexComments(tex, { maskLiterals: true })) {
  const sections = [];
  const document = resumeDocumentRange(tex, visible);
  const re = /\\section\*?\s*(?:\[[^\]\n]*]\s*)?\{/g;
  re.lastIndex = document.start;
  let match;
  while ((match = re.exec(visible)) !== null && match.index < document.end) {
    const braceStart = match.index + match[0].length - 1;
    const braceEnd = findMatchingBrace(visible, braceStart);
    if (braceEnd === -1 || braceEnd >= document.end) continue;
    sections.push({
      title: visible.slice(braceStart + 1, braceEnd).trim(),
      titleStart: braceStart + 1,
      titleEnd: braceEnd,
      headerStart: match.index,
      bodyStart: braceEnd + 1,
    });
    re.lastIndex = braceEnd + 1;
  }
  for (let i = 0; i < sections.length; i += 1) {
    sections[i].bodyEnd = sections[i + 1]?.headerStart ?? document.end;
  }
  return sections;
}

// Give the model access to fixed qualifications without making them editable.
// References and the contact header are unnecessary for matching a job.
export function extractLockedQualifications(tex = '') {
  const visible = stripLatexComments(tex, { maskLiterals: true });
  return resumeSections(tex, visible)
    .filter(({ title }) => QUALIFICATION_SECTION_RE.test(normalizedSectionTitle(title)))
    .map(({ headerStart, bodyEnd }) => visible.slice(headerStart, bodyEnd).trim())
    .join('\n\n')
    .slice(0, 4_000);
}

function findPrecedingSubheadingLabel(sectionBody, offsetInSection) {
  const prefix = sectionBody.slice(0, offsetInSection);
  const re = /\\(resumeSubheading(?:Large)?|resumeProjectHeading)\s*\{/g;
  let lastLabel = '';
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

function plainListItems(body, offset) {
  const items = [];
  const lists = [];
  const tokens = /\\(?:begin\s*\{([\w*]+)\}|end\s*\{([\w*]+)\}|item\b(\s*\[[^\]\n]*])?)/g;
  let match;
  let pending;
  const close = (end) => {
    if (!pending) return;
    const range = trimmedRange(body, pending.start, end);
    const content = body.slice(range.start, range.end);
    // In custom templates the first item can be a role heading before a
    // nested list. Keep date lines and anything structural out of the patch.
    if (content && !/\\hfill|\b(?:19|20)\d\d\b/.test(content) && isInlineResumeLatex(content)) {
      items.push({ start: offset + range.start, end: offset + range.end, itemStart: offset + pending.itemStart, itemEnd: offset + range.end });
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
      if (!label) pending = { start: tokens.lastIndex, itemStart: match.index };
    }
  }
  return items;
}

/**
 * Parse a LaTeX master/draft into deterministic editable slots:
 * - `INTRO` for a plain summary in a recognized section.
 * - `B1..Bn` for \resumeItem or uncomplicated \item bullets in editable sections.
 * - `SKILLS` for an editable skills section body.
 */
export function extractLatexSlots(tex) {
  const source = String(tex || '');
  if (!source) return { slots: [], hasSlots: false };

  const slots = [];
  const visible = stripLatexComments(source, { maskLiterals: true });
  const sections = resumeSections(source, visible);

  let bulletCounter = 0;

  for (const sec of sections) {
    const title = normalizedSectionTitle(sec.title);
    const skills = SKILLS_SECTION_RE.test(title);
    const summary = SUMMARY_SECTION_RE.test(title);
    if (!skills && !summary && !EDITABLE_BULLET_SECTIONS.some((pattern) => pattern.test(title))) continue;

    const body = visible.slice(sec.bodyStart, sec.bodyEnd);
    const items = plainListItems(body, sec.bodyStart);

    if (skills && !slots.some(({ id }) => id === 'SKILLS')) {
      // Match `\item{...}` inside `\small{\item{...}}` or `\item{...}` directly
      const itemMatch = body.match(/\\item\s*\{/);
      if (itemMatch && itemMatch.index !== undefined) {
        const openAbs = sec.bodyStart + itemMatch.index + itemMatch[0].length - 1;
        const closeAbs = findMatchingBrace(visible, openAbs);
        if (closeAbs !== -1 && closeAbs <= sec.bodyEnd) {
          const content = source.slice(openAbs + 1, closeAbs).trim();
          if (content && isInlineResumeLatex(content)) {
            slots.push({ id: 'SKILLS', label: sec.title, kind: 'skills', start: openAbs + 1, end: closeAbs, content, bracedSkills: true });
            continue;
          }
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
    const sectionSlot = summary ? { id: 'INTRO', kind: 'intro' } : skills ? { id: 'SKILLS', kind: 'skills' } : null;
    if (!items.length && sectionSlot && !slots.some(({ id }) => id === sectionSlot.id)) {
      const range = trimmedRange(visible, sec.bodyStart, sec.bodyEnd);
      const content = source.slice(range.start, range.end);
      if (content && isInlineResumeLatex(content)) slots.push({ ...sectionSlot, label: sec.title, content, ...range });
    }
    for (const item of items.sort((a, b) => a.start - b.start)) {
      const content = source.slice(item.start, item.end).trim();
      if (!content || !isInlineResumeLatex(content)) continue;
      if (skills) {
        if (!slots.some(({ id }) => id === 'SKILLS')) slots.push({ id: 'SKILLS', kind: 'skills', label: sec.title, content, ...item });
        break;
      }
      bulletCounter += 1;
      const subLabel = findPrecedingSubheadingLabel(body, item.itemStart - sec.bodyStart);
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
      !isInlineResumeLatex(cleaned)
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

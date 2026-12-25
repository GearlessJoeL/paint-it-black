import { createHash } from 'node:crypto';
import { stripLatexComments } from './latex-comments.mjs';
import {
  extractLatexSlots, findMatchingBrace, hasNewRedactionPlaceholders, innerTextRange,
  isInlineResumeLatex, SOFTEN_CLOSE, SOFTEN_OPEN,
} from './latex-slots.mjs';
import { createResumePrivacy, isReferenceSectionTitle } from './resume-privacy.mjs';
import { inspectResumeSections } from './resume-sections.mjs';
import { listContainers, listItemsMeta, plainLatexText } from './structured-edit-document.mjs';

const CONTACT = /^(?:contact|personal)(?: details| information)?[:：]?$|^(?:联系方式|个人信息|联系信息|聯絡方式|個人資料)$/iu;
const SPACING = /\\(?:[hv]space|addvspace)\*?\s*\{[^{}]*\}|\\hfill\b/g;
const MULTIPLE = /\\\\|\\(?:newline|linebreak)\b|\r?\n[ \t]*\r?\n/;

function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

// A single fact can have a source caption. Only expand wrappers that show
// their one argument verbatim, with no other text, branches, or side effects.
function captionCommands(source) {
  const commands = new Set();
  const declarations = /\\(?:re)?newcommand\s*\{\s*\\([a-zA-Z]+)\s*\}\s*\[1\]\s*\{/g;
  for (const match of source.matchAll(declarations)) {
    const start = match.index + match[0].length;
    const end = findMatchingBrace(source, start - 1);
    if (end < 0) break;
    const body = source.slice(start, end)
      .replace(/\\color\s*\{[\w-]+\}|\\fontsize\s*\{[\d.pt]+\}\s*\{[\d.pt]+\}|\\(?:selectfont|par|small|footnotesize|itshape|bfseries)\b/g, '')
      .replace(/[{}\s]/g, '');
    if (body === '#1') commands.add(match[1]);
    else commands.delete(match[1]);
  }
  return commands;
}

function sectionText(body, captions) {
  let value = body.replace(SPACING, ' ').trim();
  const caption = /\\par\s*\\([a-zA-Z]+)\s*\{/.exec(value);
  if (caption && captions.has(caption[1])) {
    const open = caption.index + caption[0].length - 1;
    if (findMatchingBrace(value, open) !== value.length - 1) return '';
    value = value.slice(0, caption.index) + ' ' + value.slice(open);
  }
  value = value.replace(/\\par\s*$/, '').trim();
  if (MULTIPLE.test(value) || !isInlineResumeLatex(value)) return '';
  return plainLatexText(value);
}

// Offsets and grouping stay in the companion. The client only chooses IDs
// from this revision, never supplies replacement text or TeX boundaries.
export function resumeGapTargets(latex, fingerprint, usage) {
  const layout = inspectResumeSections(latex, fingerprint, usage);
  if (!layout) return [];
  const { visible, sections } = layout;
  const { slots } = extractLatexSlots(latex, { includeOtherBullets: true });
  const byItem = new Map(slots.map((slot) => [slot.itemStart, slot]));
  const captions = captionCommands(visible.slice(0, visible.search(/\\begin\s*\{document\}/)));
  const privacy = createResumePrivacy(latex);
  const targets = [];
  function add(section, text, kind, range, cut, group) {
    const { label } = section;
    if (!text || !label || /\\url\b/.test(visible.slice(range.start, range.end)) ||
        hasNewRedactionPlaceholders('', text + label) ||
        privacy.sanitizeText(text) !== text || privacy.sanitizeText(label) !== label ||
        /https?:\/\/|www\.|(?:mailto|tel):/i.test(text + label)) return;
    const { start, end, softened = false } = range;
    const id = createHash('sha256').update(section.id + ':' + start).digest('hex').slice(0, 24);
    targets.push({ id, label, text, kind, softened, start, end, cut, group });
  }

  for (const section of sections) {
    if (isReferenceSectionTitle(section.title) || CONTACT.test(section.title) || section.appliedExperience) continue;
    const { bodyStart, bodyEnd, removalStart, sectionEnd } = section;
    const body = visible.slice(bodyStart, bodyEnd);
    if (stripLatexComments(latex.slice(bodyStart, bodyEnd)) !== body) continue; // Opaque literals.
    const sectionCut = { start: removalStart, end: sectionEnd };
    const containers = listContainers(visible, section);
    if (!containers.length) {
      // Never infer a whole-section cut from a single line in a complex layout.
      const range = innerTextRange(visible, bodyStart + body.length - body.trimStart().length,
        bodyStart + body.trimEnd().length);
      const text = sectionText(visible.slice(range.start, range.end), captions);
      add(section, text, 'section', range, sectionCut);
      continue;
    }
    for (const container of containers) {
      const entries = listItemsMeta(visible, container, byItem);
      if (!entries?.length) continue;
      const direct = !visible.slice(bodyStart, container.start).replace(SPACING, '').trim() &&
        !visible.slice(container.end, bodyEnd).replace(SPACING, '').trim();
      const group = { count: entries.length, cut: direct ? sectionCut : { start: container.start, end: container.end } };
      for (const { slot, deleteStart, deleteEnd } of entries) {
        if (MULTIPLE.test(slot.content)) continue;
        const kind = direct && entries.length === 1 ? 'section' : 'bullet';
        add(section, plainLatexText(slot.content), kind, slot, { start: deleteStart, end: deleteEnd }, group);
      }
    }
  }
  return targets;
}

export function applyGapChanges(latex, targets, changes) {
  if (!Array.isArray(changes) || !changes.length) invalid('Select an item to hide or soften.');
  const available = new Map(targets.map((target) => [target.id, target]));
  const edits = [];
  const lists = new Map();
  const changeSummary = [];
  for (const change of changes) {
    const target = available.get(change?.id);
    if (!target) invalid('Choose each item once from the current draft.');
    available.delete(change.id);
    const { label, kind, start, end, softened, cut, group } = target;
    const zh = /\p{Script=Han}/u.test(label);
    if (change.action === 'soften' && !softened) {
      edits.push({ start, end, replacement: SOFTEN_OPEN + latex.slice(start, end) + SOFTEN_CLOSE });
      changeSummary.push(zh
        ? '已缩小“' + label + '”' + (kind === 'section' ? '整节正文' : '中一条内容') + '的字号。'
        : 'Reduced the text size of ' + (kind === 'section' ? 'the content in' : 'a bullet in') + ' “' + label + '”.');
    } else if (change.action === 'hide') {
      if (group) {
        if (!lists.has(group)) lists.set(group, []);
        lists.get(group).push(cut);
      } else {
        edits.push(cut);
      }
      changeSummary.push(zh
        ? '已隐藏“' + label + '”' + (kind === 'section' ? '整节。' : '中的一条内容。')
        : (kind === 'section' ? 'Hid “' : 'Hid a bullet in “') + label + '”.');
    } else {
      invalid('Choose a supported change from the current draft.');
    }
  }
  // Do not leave an empty list or a heading with no content. Under a role,
  // remove only the list itself, preserving the employer, title and dates.
  for (const [group, cuts] of lists) {
    if (cuts.length === group.count) edits.push(group.cut);
    else edits.push(...cuts);
  }
  let boundary = latex.length;
  for (const { start, end, replacement = '' } of edits.sort((a, b) => b.start - a.start)) {
    if (start < 0 || end > boundary || start >= end) invalid('These resume changes overlap or are stale.');
    latex = latex.slice(0, start) + replacement + latex.slice(end);
    boundary = start;
  }
  return { latex, changeSummary, removesExperience: false };
}

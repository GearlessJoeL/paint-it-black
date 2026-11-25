import { createHash } from 'node:crypto';
import { stripLatexComments } from './latex-comments.mjs';
import {
  extractLatexSlots, findMatchingBrace, hasBalancedLatexBraces, hasNewRedactionPlaceholders,
  isResumeOverviewSection, resumeSections,
} from './latex-slots.mjs';
import { createResumePrivacy, isReferenceSectionTitle } from './resume-privacy.mjs';

const ROLE_HEADING = /(?<!\\)\\(resumeSubheading(?:Large)?|resumeProjectHeading|sub(?:sub)?section\*?)\s*(?:\[[^\]\r\n]*]\s*)?\{/g;
const LIST_TOKEN = /(?<!\\)\\(?:(begin|end)\s*\{\s*([A-Za-z*]+)\s*\}|(resume(?:Item|Sub[Hh]eading)List)(Start|End)\b|(resumeItem|item)\b)/g;
const LINK_OR_PRIVATE = /\\(?:href|url)\b|PBPRIVATE(?:\d+|HEADER|REFERENCES)END/i;
const ESCAPED_TEXT = {
  '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '$': '\\$', '&': '\\&', '%': '\\%',
  '#': '\\#', '_': '\\_', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}',
  '<': '\\texttt{<}', '>': '\\texttt{>}', '|': '\\textbar{}',
};
const LITERAL_COMMANDS = {
  textbackslash: '\\', textasciicircum: '^', textasciitilde: '~', textbar: '|', textgreater: '>', textless: '<',
  textemdash: '—', textendash: '–', textrightarrow: '→', ldots: '…', dots: '…', times: '×',
  TeX: 'TeX', LaTeX: 'LaTeX',
};

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function plainLatexText(value) {
  return String(value ?? '')
    .replace(/\\href\s*\{(?:\\.|[^}\\])*\}\s*\{/g, '{')
    .replace(/\\url\s*\{(?:\\.|[^}\\])*\}/g, '')
    .replace(/\\([A-Za-z@]+)(?:\{\})?|\\([&%_#$~^{}])|\\\\|[{}~]/g, (token, command, literal) => {
      if (literal) return literal;
      if (Object.hasOwn(LITERAL_COMMANDS, command)) return LITERAL_COMMANDS[command];
      if (token === '~' || token === '\\\\' || command === 'nobreakspace' || command === 'newline') return ' ';
      return '';
    })
    .replace(/\s+/g, ' ').trim();
}

function normalized(value) {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function readGroup(source, start) {
  const opening = start + source.slice(start).match(/^\s*/)[0].length;
  const closing = findMatchingBrace(source, opening);
  return closing < 0 ? null : { value: source.slice(opening + 1, closing), end: closing + 1 };
}

function roleHeadings(visible, section, occurrenceByIdentity) {
  const roles = [];
  const headings = new RegExp(ROLE_HEADING.source, ROLE_HEADING.flags);
  headings.lastIndex = section.bodyStart;
  for (let match; (match = headings.exec(visible)) && match.index < section.bodyEnd;) {
    const command = match[1];
    const subheading = command.startsWith('resumeSubheading');
    const argCount = subheading ? 4 : command === 'resumeProjectHeading' ? 2 : 1;
    const args = [];
    let end = headings.lastIndex - 1;
    for (let i = 0; i < argCount; i += 1) {
      const group = readGroup(visible, end);
      if (!group || group.end > section.bodyEnd) break;
      args.push(plainLatexText(group.value));
      end = group.end;
    }
    // An unrecognized heading still ends the previous role's scope.
    const position = match.index;
    if (args.length !== argCount || !args[0]) {
      roles.push({ start: position, end, role: null, roleId: null });
      continue;
    }
    headings.lastIndex = end;
    const [organization, dates = '', title = ''] = args;
    const role = { organization, title, dates };
    const identity = [plainLatexText(section.title), organization, title, dates].map(normalized);
    const key = JSON.stringify(identity);
    const occurrence = (occurrenceByIdentity.get(key) || 0) + 1;
    occurrenceByIdentity.set(key, occurrence);
    roles.push({ start: position, end, role, roleId: 'role-' + digest([...identity, occurrence]).slice(0, 24) });
  }
  return roles;
}

function roleAt(roles, offset) {
  const heading = roles.findLast(({ start }) => start < offset);
  return heading && heading.end <= offset ? heading : null;
}

function roleForBullet(visible, roles, containers, bullets, slot) {
  const container = containers.find(({ items }) => items.some(({ position }) => position === slot.itemStart));
  const boundary = container?.start ?? slot.itemStart;
  const heading = roleAt(roles, boundary);
  if (!heading?.roleId) return null;
  if (container) return visible.slice(heading.end, boundary).trim() ? null : heading;

  // Some templates use only consecutive \resumeItem calls for a role.
  let previousEnd = heading.end;
  for (const bullet of bullets) {
    if (bullet.itemStart < heading.end) continue;
    if (bullet.itemStart > slot.itemStart) break;
    if (!visible.startsWith('\\resumeItem', bullet.itemStart) || visible.slice(previousEnd, bullet.itemStart).trim()) return null;
    previousEnd = bullet.itemEnd;
  }
  return heading;
}

function listContainers(visible, section) {
  const matcher = new RegExp(LIST_TOKEN.source, LIST_TOKEN.flags);
  matcher.lastIndex = section.bodyStart;
  const stack = [];
  const lists = [];

  for (let match; (match = matcher.exec(visible)) && match.index < section.bodyEnd;) {
    const [, boundary, environment, wrapper, edge, item] = match;
    if (item) {
      stack.at(-1)?.items.push({ position: match.index, command: item });
      continue;
    }
    const name = (environment || wrapper).toLowerCase();
    if (boundary === 'begin' || edge === 'Start') {
      const allowsItems = ['itemize', 'enumerate', 'resumeitemlist'].includes(name);
      const supported = allowsItems || name === 'resumesubheadinglist';
      const parent = stack.at(-1);
      if (parent) parent.hasChildren = true;
      stack.push({
        name, allowsItems, supported, start: match.index, bodyStart: matcher.lastIndex,
        items: [], hasChildren: false,
        recognizedParents: stack.every((ancestor) => ancestor.supported),
      });
      continue;
    }
    const container = stack.pop();
    if (container?.name !== name) return [];
    if (container.allowsItems && container.recognizedParents) {
      lists.push({ ...container, bodyEnd: match.index });
    }
  }
  return stack.length ? [] : lists;
}

function tailTrimmedEnd(visible, start, end) {
  return start + visible.slice(start, end).trimEnd().length;
}

function bulletStyle(visible, container, slotsByItem) {
  const { items, bodyStart, bodyEnd, hasChildren } = container;
  if (!items.length || hasChildren) return null;
  const styles = [];
  // List options belong to the user's existing template.
  const options = visible.slice(bodyStart, bodyEnd).match(/^\s*\[[^\]]*\]/);
  let previousEnd = options ? bodyStart + options[0].length : bodyStart;
  for (const { position, command } of items) {
    const slot = slotsByItem.get(position);
    if (!slot || slot.itemEnd > bodyEnd) return null;
    const gap = visible.slice(previousEnd, position);
    const wrapper = gap.match(/^\s*\\(small|footnotesize|scriptsize)\s*\{\s*$/);
    if (!wrapper && gap.trim()) return null;
    const wrapperStart = wrapper ? previousEnd + gap.indexOf('\\') : position;
    previousEnd = slot.itemEnd;
    if (wrapper) {
      const close = visible.slice(previousEnd, bodyEnd).match(/^\s*}/);
      if (!close) return null;
      previousEnd += close[0].length;
    }
    const braced = command === 'resumeItem' || slot.braced;
    styles.push({
      prefix: (wrapper ? '\\' + wrapper[1] + '{' : '') + '\\' + command + (braced ? '{' : ' '),
      suffix: (braced ? '}' : '') + (wrapper ? '}' : ''),
      wrapperStart,
    });
  }
  if (visible.slice(previousEnd, bodyEnd).trim()) return null;
  const last = styles.at(-1);
  return styles.every(({ prefix, suffix }) => prefix === last.prefix && suffix === last.suffix) ? last : null;
}

function insertionBeforeListEnd(source, visible, container, style) {
  const end = container.bodyEnd;
  const endLine = visible.lastIndexOf('\n', end - 1) + 1;
  const beforeEnd = visible.slice(endLine, end);
  const itemLine = visible.lastIndexOf('\n', style.wrapperStart - 1) + 1;
  const itemIndent = visible.slice(itemLine, style.wrapperStart);
  const ending = source.includes('\r\n') ? '\r\n' : '\n';
  const indent = /^[\t ]*$/.test(itemIndent) ? itemIndent : '  ';
  const ownLine = /^[\t ]*$/.test(beforeEnd);
  return {
    index: ownLine ? endLine : end,
    prefix: (ownLine ? '' : ending) + indent + style.prefix,
    suffix: style.suffix + ending,
  };
}

function skillFields(visible, slot) {
  const fields = [];
  const contents = visible.slice(slot.start, slot.end);
  const separators = /(?<!\\)(?:\\\\(?:\[[^\]\r\n]*])?|\\(?:newline|linebreak)\b)/g;
  let start = slot.start;
  for (const separator of contents.matchAll(separators)) {
    fields.push([start, slot.start + separator.index]);
    start = slot.start + separator.index + separator[0].length;
  }
  fields.push([start, slot.end]);
  return fields.flatMap(([start, end]) => {
    let index = tailTrimmedEnd(visible, start, end);
    const field = visible.slice(start, index);
    const text = plainLatexText(field);
    if (!text || LINK_OR_PRIVATE.test(field) || hasNewRedactionPlaceholders('', field) || !hasBalancedLatexBraces(field) ||
        /\\(?:begin|end|item|tabularnewline)\b|(?<!\\)&/.test(field)) return [];
    const wholeStyle = field.match(/^\s*\\(?:textbf|textit|texttt|textnormal|emph)\s*\{/);
    if (wholeStyle && findMatchingBrace(field, wholeStyle[0].length - 1) === field.length - 1) index -= 1;
    return [{ index, text }];
  });
}

function hasIdentifyingText(text, privacy) {
  return privacy.sanitizeText(text) !== text ||
    /(?:https?:\/\/|www\.|(?:mailto|tel):|(?:^|\n)\s*(?:name|contact|email|phone|address|date of birth)\s*:)/i.test(text);
}

function isPlainOverview(value, text, privacy) {
  const bare = value.replace(/\\(?:[&%_#$~^{}]|text(?:backslash|asciicircum|asciitilde|bar)\{\}|texttt\{[<>]\})/g, '');
  return !/[\\{}$%&_#^~]|\r?\n[ \t]*\r?\n/u.test(bare) &&
    !hasIdentifyingText(value, privacy) && !hasIdentifyingText(text, privacy);
}

function analyzeDocument(tex, revisionId) {
  const source = String(tex ?? '');
  const visible = stripLatexComments(source, { maskLiterals: true });
  const revision = digest([String(revisionId ?? ''), source]);
  const { slots } = extractLatexSlots(source);
  const sections = [];
  const targets = new Map();
  const occurrenceByIdentity = new Map();
  let overviewPrivacy;

  for (const section of resumeSections(source, visible)) {
    if (isReferenceSectionTitle(section.title)) continue;
    const name = plainLatexText(section.title);
    const sectionId = 'section-' + digest([revision, section.headerStart]).slice(0, 24);
    const sectionSlots = slots.filter(({ start }) => start >= section.bodyStart && start < section.bodyEnd);
    const overview = isResumeOverviewSection(section.title);
    const bullets = sectionSlots.filter(({ kind }) => kind === 'bullet');
    const rewrites = overview ? sectionSlots.filter(({ kind }) => kind === 'bullet' || kind === 'intro') : bullets;
    const skills = sectionSlots.filter(({ kind }) => kind === 'skills');
    const roles = bullets.length && !overview ? roleHeadings(visible, section, occurrenceByIdentity) : [];
    const containers = bullets.length ? listContainers(visible, section) : [];
    const targetIds = [];
    const addTarget = (operation, offset, text, heading, edit) => {
      const id = 'target-' + digest([revision, operation, offset]).slice(0, 24);
      const textKind = edit.intro ? 'paragraph' : operation === 'add_skills' ? 'skills' : 'bullet';
      const descriptor = { id, operation, textKind, section: name, role: heading?.role || null, roleId: heading?.roleId || null, text };
      targets.set(id, { descriptor, edit });
      targetIds.push(id);
    };

    for (const slot of rewrites) {
      const original = source.slice(slot.start, slot.end);
      if (original !== visible.slice(slot.start, slot.end) || LINK_OR_PRIVATE.test(original) ||
          hasNewRedactionPlaceholders('', original)) continue;
      const text = plainLatexText(original);
      if (!text) continue;
      const intro = slot.kind === 'intro';
      if (intro) {
        overviewPrivacy ||= createResumePrivacy(source);
        if (!isPlainOverview(original, text, overviewPrivacy)) continue;
      }
      const start = slot.start + (original.length - original.trimStart().length);
      const end = tailTrimmedEnd(visible, start, slot.end);
      const heading = intro ? null : roleForBullet(visible, roles, containers, bullets, slot);
      addTarget('rewrite_bullet', start, text, heading, { start, end, intro });
    }

    for (const slot of skills) {
      if (source.slice(slot.start, slot.end) !== visible.slice(slot.start, slot.end)) continue;
      for (const { index, text } of skillFields(visible, slot)) {
        addTarget('add_skills', index, text, null, { start: index, end: index });
      }
    }

    if (bullets.length && (overview || roles.length)) {
      const slotsByItem = new Map(bullets.map((slot) => [slot.itemStart, slot]));
      const byRole = new Map();
      for (const container of containers) {
        const heading = roleAt(roles, container.start);
        const scope = overview ? sectionId : heading?.roleId;
        if (!scope || roles.some(({ start }) => start > container.start && start < container.bodyEnd)) continue;
        if (!byRole.has(scope)) byRole.set(scope, []);
        byRole.get(scope).push({ container, heading });
      }
      for (const candidates of byRole.values()) {
        if (candidates.length !== 1) continue;
        const [{ container, heading }] = candidates;
        if (heading && visible.slice(heading.end, container.start).trim()) continue;
        const style = bulletStyle(visible, container, slotsByItem);
        if (!style) continue;
        const { index, prefix, suffix } = insertionBeforeListEnd(source, visible, container, style);
        const context = container.items.map(({ position }) => plainLatexText(slotsByItem.get(position).content)).join('\n');
        addTarget('append_bullet', index, context, heading, { start: index, end: index, prefix, suffix });
      }
    }
    sections.push({
      id: sectionId, name, kind: skills.length ? 'skills' : overview ? 'overview' : bullets.length ? 'experience' : 'protected',
      roles: roles.filter(({ role }) => role).map(({ role, roleId }) => ({ ...role, roleId })),
      targetIds,
    });
  }
  return { source, revision, sections, targets, overviewPrivacy };
}

export function describeStructuredEditDocument(tex, { revisionId } = {}) {
  const { revision, sections, targets } = analyzeDocument(tex, revisionId);
  return { revision, sections, targets: [...targets.values()].map(({ descriptor }) => descriptor) };
}

function checkedText(value) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/.test(value) || hasNewRedactionPlaceholders('', value) ||
      /\\(?:[a-zA-Z@]+|\\)/.test(value)) {
    throw new Error('Use one line of plain text for each resume edit.');
  }
  return value.trim().normalize('NFC');
}

function escapeText(value) {
  return value.replace(/[\\{}$&%#_~^<>|]/g, (char) => ESCAPED_TEXT[char]);
}

function newSkillTerms(operation, previousText) {
  const source = operation.skills ?? (typeof operation.text === 'string' ? operation.text.split(/\s*[,;]\s*/) : null);
  if (!Array.isArray(source) || !source.length) throw new Error('Include at least one skill to add.');
  const alreadyListed = new Set(previousText.replace(/^[^:]+:\s*/, '').split(/\s*[,;·|]\s*/).map(normalized));
  const additions = [];
  for (const skill of source) {
    const term = checkedText(skill);
    if (/[,;|]/.test(term)) throw new Error('Supply each skill as an individual term.');
    const key = normalized(term);
    if (alreadyListed.has(key)) continue;
    alreadyListed.add(key);
    additions.push(term);
  }
  if (!additions.length) throw new Error('These skills are already listed in this field.');
  return additions;
}

export function applyStructuredEdits(tex, { revisionId, operations } = {}) {
  const { source, targets, overviewPrivacy } = analyzeDocument(tex, revisionId);
  if (!Array.isArray(operations)) throw new Error('Resume edits must be an array.');
  const applied = [];
  const edits = [];
  const seen = new Set();
  for (const operation of operations) {
    const { descriptor, edit } = targets.get(operation?.targetId) || {};
    if (!descriptor || descriptor.operation !== operation.operation) throw new Error('The resume edit target is unavailable or stale.');
    if (seen.has(descriptor.id)) throw new Error('A resume edit target can only be used once.');
    seen.add(descriptor.id);
    const { start, end, prefix = '', suffix = '', intro = false } = edit;
    const before = descriptor.text;
    let text;
    let replacement;
    if (operation.operation === 'add_skills') {
      const skills = newSkillTerms(operation, before);
      text = skills.join(', ');
      const separator = /[,:;]$/.test(before) ? ' ' : ', ';
      replacement = separator + escapeText(text);
    } else {
      text = checkedText(operation.text);
      if (intro && hasIdentifyingText(text, overviewPrivacy)) throw new Error('Use summary text without contact details.');
      if (operation.operation === 'rewrite_bullet' && text === before) throw new Error('The rewritten bullet is unchanged.');
      replacement = prefix + escapeText(text) + suffix;
    }
    edits.push({ start, end, replacement });
    applied.push({
      operation: descriptor.operation, textKind: descriptor.textKind, targetId: descriptor.id,
      section: descriptor.section, roleId: descriptor.roleId, before, text,
    });
  }

  let latex = source;
  let boundary = source.length;
  for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (end > boundary) throw new Error('Resume edit targets overlap.');
    latex = latex.slice(0, start) + replacement + latex.slice(end);
    boundary = start;
  }
  return { latex, applied };
}

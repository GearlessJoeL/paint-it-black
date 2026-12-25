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

export function plainLatexText(value) {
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
  const add = (start, end, role) => {
    if (!role) {
      roles.push({ start, end, role: null, roleId: null });
      return;
    }
    const identity = [plainLatexText(section.title), role.organization, role.title, role.dates].map(normalized);
    const key = JSON.stringify(identity);
    const occurrence = (occurrenceByIdentity.get(key) || 0) + 1;
    occurrenceByIdentity.set(key, occurrence);
    roles.push({ start, end, role, roleId: 'role-' + digest([...identity, occurrence]).slice(0, 24) });
  };
  for (const { start, end, args } of section.customRoles || []) {
    const title = args.map(plainLatexText).filter(Boolean).join(' · ');
    add(start, end, title ? { organization: '', title, dates: '' } : null);
  }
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
      add(position, end, null);
      continue;
    }
    headings.lastIndex = end;
    const [organization, dates = '', title = ''] = args;
    add(position, end, { organization, title, dates });
  }
  return roles.sort((a, b) => a.start - b.start);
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

  // Some templates use only consecutive standalone bullet calls for a role.
  let previousEnd = heading.end;
  for (const bullet of bullets) {
    if (bullet.itemStart < heading.end) continue;
    if (bullet.itemStart > slot.itemStart) break;
    if ((!bullet.customBullet && !visible.startsWith('\\resumeItem', bullet.itemStart)) || visible.slice(previousEnd, bullet.itemStart).trim()) return null;
    previousEnd = bullet.itemEnd;
  }
  return heading;
}

export function listContainers(visible, section) {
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
      lists.push({ ...container, bodyEnd: match.index, end: matcher.lastIndex });
    }
  }
  return stack.length ? [] : lists;
}

function tailTrimmedEnd(visible, start, end) {
  return start + visible.slice(start, end).trimEnd().length;
}

function markdownLatexText(value) {
  let out = '';
  let i = 0;
  const src = String(value ?? '');
  while (i < src.length) {
    const match = src.slice(i).match(/^\\textbf\s*\{/);
    if (match) {
      const braceStart = i + match[0].length - 1;
      const braceEnd = findMatchingBrace(src, braceStart);
      if (braceEnd > braceStart) {
        const inner = plainLatexText(src.slice(braceStart + 1, braceEnd));
        out += inner ? `**${inner}**` : '';
        i = braceEnd + 1;
        continue;
      }
    }
    const nextBold = src.indexOf('\\textbf', i + 1);
    const chunkEnd = nextBold >= 0 ? nextBold : src.length;
    out += src.slice(i, chunkEnd);
    i = chunkEnd;
  }
  return plainLatexText(out);
}

export function listItemsMeta(visible, container, slotsByItem) {
  const { items, bodyStart, bodyEnd, hasChildren } = container;
  if (!items.length || hasChildren) return null;
  const options = visible.slice(bodyStart, bodyEnd).match(/^\s*\[[^\]]*\]/);
  let previousEnd = options ? bodyStart + options[0].length : bodyStart;
  const entries = [];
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
    const itemFinish = previousEnd;
    const lineStart = visible.lastIndexOf('\n', wrapperStart - 1) + 1;
    const deleteStart = /^[\t ]*$/.test(visible.slice(lineStart, wrapperStart)) ? lineStart : wrapperStart;
    const trailingNewline = visible.slice(itemFinish, bodyEnd).match(/^[\t ]*\r?\n/);
    const deleteEnd = trailingNewline ? itemFinish + trailingNewline[0].length : itemFinish;
    const braced = command === 'resumeItem' || slot.braced;
    entries.push({
      slot,
      wrapperStart,
      itemFinish,
      deleteStart,
      deleteEnd,
      prefix: (wrapper ? '\\' + wrapper[1] + '{' : '') + '\\' + command + (braced ? '{' : ' '),
      suffix: (braced ? '}' : '') + (wrapper ? '}' : ''),
    });
  }
  if (visible.slice(previousEnd, bodyEnd).trim()) return null;
  return entries;
}

function bulletStyle(visible, container, slotsByItem) {
  const entries = listItemsMeta(visible, container, slotsByItem);
  if (!entries?.length) return null;
  const last = entries.at(-1);
  return entries.every(({ prefix, suffix }) => prefix === last.prefix && suffix === last.suffix) ? last : null;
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
  return fields.flatMap(([rawStart, end]) => {
    const trimmedStart = rawStart + (visible.slice(rawStart, end).match(/^\s*/)?.[0].length || 0);
    let index = tailTrimmedEnd(visible, trimmedStart, end);
    const fieldEnd = index;
    const field = visible.slice(trimmedStart, fieldEnd);
    const text = plainLatexText(field);
    if (!text || LINK_OR_PRIVATE.test(field) || hasNewRedactionPlaceholders('', field) || !hasBalancedLatexBraces(field) ||
        /\\(?:begin|end|item|tabularnewline)\b|(?<!\\)&/.test(field)) return [];
    const wholeStyle = field.match(/^\s*\\(?:textbf|textit|texttt|textnormal|emph)\s*\{/);
    if (wholeStyle && findMatchingBrace(field, wholeStyle[0].length - 1) === field.length - 1) index -= 1;
    const boldPrefix = /^\\textbf\s*\{[^{}]+\}\s*:/.test(field);
    return [{ fieldStart: trimmedStart, fieldEnd, index, text, boldPrefix }];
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
    const addTarget = (operation, offset, text, heading, edit, extraDescriptor = {}) => {
      const id = 'target-' + digest([revision, operation, offset]).slice(0, 24);
      const textKind = edit.intro ? 'paragraph' : operation === 'add_skills' ? 'skills' : 'bullet';
      const descriptor = {
        id, operation, textKind, section: name, role: heading?.role || null, roleId: heading?.roleId || null, text,
        ...extraDescriptor,
      };
      targets.set(id, { descriptor, edit });
      targetIds.push(id);
      return id;
    };

    const slotsByItem = new Map(bullets.map((slot) => [slot.itemStart, slot]));
    const itemMetaBySlotStart = new Map();
    const containerMeta = new Map();
    for (let cIndex = 0; cIndex < containers.length; cIndex += 1) {
      const container = containers[cIndex];
      const entries = listItemsMeta(visible, container, slotsByItem);
      if (!entries) continue;
      const listKey = `${sectionId}:list:${cIndex}`;
      containerMeta.set(container, { listKey, entries });
      for (const entry of entries) {
        itemMetaBySlotStart.set(entry.slot.start, { ...entry, listKey, listItemCount: entries.length });
      }
    }

    const targetIdBySlotStart = new Map();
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
      const meta = intro ? null : itemMetaBySlotStart.get(slot.start);
      const formatted = /\\textbf\s*\{/.test(original) ? markdownLatexText(original) : '';
      const id = addTarget('rewrite_bullet', start, text, heading, {
        start, end, intro,
        ...(meta && { deleteStart: meta.deleteStart, deleteEnd: meta.deleteEnd, listKey: meta.listKey, listItemCount: meta.listItemCount }),
      }, {
        ...(formatted && formatted !== text && { formattedText: formatted }),
      });
      targetIdBySlotStart.set(slot.start, id);
    }

    for (const slot of skills) {
      if (source.slice(slot.start, slot.end) !== visible.slice(slot.start, slot.end)) continue;
      for (const { fieldStart, fieldEnd, index, text, boldPrefix } of skillFields(visible, slot)) {
        addTarget('add_skills', index, text, null, { start: index, end: index, fieldStart, fieldEnd, boldPrefix });
      }
    }

    if (bullets.length && (overview || roles.length)) {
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
        const cMeta = containerMeta.get(container);
        const listItems = cMeta && cMeta.entries.length >= 2 &&
          cMeta.entries.every((e) => targetIdBySlotStart.has(e.slot.start))
          ? cMeta.entries.map((e) => ({
            targetId: targetIdBySlotStart.get(e.slot.start),
            start: e.wrapperStart,
            end: e.itemFinish,
            text: plainLatexText(e.slot.content),
          }))
          : null;
        addTarget('append_bullet', index, context, heading, {
          start: index, end: index, prefix, suffix,
          ...(listItems && { listItems }),
        }, {
          ...(listItems && { bulletIds: listItems.map(({ targetId }) => targetId) }),
        });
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

export function escapeText(value) {
  return value.replace(/[\\{}$&%#_~^<>|]/g, (char) => ESCAPED_TEXT[char]);
}

function escapeWithBold(value) {
  let out = '';
  let last = 0;
  for (const match of value.matchAll(/\*\*([^*\n]+?)\*\*/g)) {
    if (match.index > last) out += escapeText(value.slice(last, match.index));
    out += `\\textbf{${escapeText(match[1])}}`;
    last = match.index + match[0].length;
  }
  if (last < value.length) out += escapeText(value.slice(last));
  return out;
}

export function stripInlineMarkdown(value) {
  return String(value ?? '').replace(/\*\*([^*\n]+?)\*\*/g, '$1');
}

function compatibleOperation(targetOperation, requestedOperation) {
  if (targetOperation === requestedOperation) return true;
  if (targetOperation === 'rewrite_bullet' && requestedOperation === 'delete_bullet') return true;
  if (targetOperation === 'append_bullet' && requestedOperation === 'reorder_bullets') return true;
  if (targetOperation === 'add_skills' && requestedOperation === 'rewrite_skills') return true;
  return false;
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

export function parseBulletOrder(text) {
  return String(text || '').split(/[\s,;|]+/).filter(Boolean);
}

export function applyStructuredEdits(tex, { revisionId, operations } = {}) {
  const { source, targets, overviewPrivacy } = analyzeDocument(tex, revisionId);
  if (!Array.isArray(operations)) throw new Error('Resume edits must be an array.');
  const applied = [];
  const edits = [];
  const rewrites = new Map();
  const reorders = [];
  const seen = new Set();
  const deletionsByList = new Map();
  for (const operation of operations) {
    const { descriptor, edit } = targets.get(operation?.targetId) || {};
    const opName = operation?.operation;
    if (!descriptor || !compatibleOperation(descriptor.operation, opName)) {
      throw new Error('The resume edit target is unavailable or stale.');
    }
    if (seen.has(descriptor.id)) throw new Error('A resume edit target can only be used once.');
    seen.add(descriptor.id);
    const { start, end, prefix = '', suffix = '', intro = false } = edit;
    const before = descriptor.text;
    let text;
    if (opName === 'add_skills') {
      const skills = newSkillTerms(operation, before);
      text = skills.join(', ');
      const separator = /[,:;]$/.test(before) ? ' ' : ', ';
      edits.push({ start, end, replacement: separator + escapeText(text) });
    } else if (opName === 'rewrite_skills') {
      text = checkedText(operation.text);
      let replacement;
      const labeled = edit.boldPrefix && !text.includes('**') && text.match(/^([^:]{1,60}):\s*(.*)$/);
      if (labeled) {
        replacement = `\\textbf{${escapeText(labeled[1].trim())}}: ${escapeWithBold(labeled[2].trim())}`;
      } else {
        replacement = escapeWithBold(text);
      }
      if (replacement === source.slice(edit.fieldStart, edit.fieldEnd)) {
        throw new Error('The skills line is unchanged.');
      }
      edits.push({ start: edit.fieldStart, end: edit.fieldEnd, replacement });
    } else if (opName === 'delete_bullet') {
      if (intro || edit.deleteStart == null || edit.deleteEnd == null || !edit.listKey) {
        throw new Error('This item cannot be deleted safely in the template.');
      }
      const nextCount = (deletionsByList.get(edit.listKey) || 0) + 1;
      if (edit.listItemCount - nextCount < 1) {
        throw new Error('Keep at least one bullet in each list so the template stays valid.');
      }
      deletionsByList.set(edit.listKey, nextCount);
      text = '';
      edits.push({ start: edit.deleteStart, end: edit.deleteEnd, replacement: '' });
    } else if (opName === 'reorder_bullets') {
      if (!Array.isArray(edit.listItems) || edit.listItems.length < 2) {
        throw new Error('This list needs at least two bullets to reorder.');
      }
      const rawOrder = Array.isArray(operation.order) ? operation.order : parseBulletOrder(operation.text);
      const currentIds = edit.listItems.map(({ targetId }) => targetId);
      if (rawOrder.length !== currentIds.length || new Set(rawOrder).size !== currentIds.length ||
          rawOrder.some((id) => !currentIds.includes(id))) {
        throw new Error('Provide every bullet ID in the list exactly once to reorder.');
      }
      if (rawOrder.every((id, index) => id === currentIds[index])) {
        throw new Error('The bullet order is unchanged.');
      }
      const byId = new Map(edit.listItems.map((item) => [item.targetId, item]));
      reorders.push({ slots: edit.listItems, order: rawOrder.map(id => byId.get(id)), index: applied.length });
    } else {
      text = checkedText(operation.text);
      if (intro && hasIdentifyingText(text, overviewPrivacy)) throw new Error('Use summary text without contact details.');
      const renderedInline = escapeWithBold(text);
      if (opName === 'rewrite_bullet' && renderedInline === source.slice(start, end)) {
        throw new Error('The rewritten bullet is unchanged.');
      }
      const replacement = prefix + renderedInline + suffix;
      if (opName === 'rewrite_bullet') rewrites.set(descriptor.id, { start, end, replacement, text });
      else edits.push({ start, end, replacement });
    }
    applied.push({
      operation: opName, textKind: descriptor.textKind, targetId: descriptor.id,
      section: descriptor.section, roleId: descriptor.roleId, before, text,
    });
  }

  // Resolve moves only after all rewrites are known. Each item carries its own
  // TeX wrapper and edited body to its destination, including unmoved items.
  for (const { slots, order, index } of reorders) {
    const labels = [];
    for (const [i, item] of order.entries()) {
      const rewrite = rewrites.get(item.targetId);
      const replacement = rewrite
        ? source.slice(item.start, rewrite.start) + rewrite.replacement + source.slice(rewrite.end, item.end)
        : source.slice(item.start, item.end);
      rewrites.delete(item.targetId);
      edits.push({ start: slots[i].start, end: slots[i].end, replacement });
      labels.push(`${i + 1}. ${rewrite?.text ?? item.text}`);
    }
    applied[index].text = labels.join(' | ');
  }
  edits.push(...rewrites.values());

  let latex = source;
  let boundary = source.length;
  for (const { start, end, replacement } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    if (end > boundary) throw new Error('Resume edit targets overlap.');
    latex = latex.slice(0, start) + replacement + latex.slice(end);
    boundary = start;
  }
  return { latex, applied };
}

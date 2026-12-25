import { createHash } from 'node:crypto';
import { plainExperienceText } from './experience-library.mjs';
import { stripLatexComments } from './latex-comments.mjs';
import { extractLatexSlots, isResumeOverviewSection, resumeSections } from './latex-slots.mjs';
import { escapeText, plainLatexText } from './structured-edit-document.mjs';

const INVALID_LAYOUT = 'The draft contains section boundaries that cannot be edited. Use the TeX editor for this layout.';
const EMPTY_LIST_STYLE = { open: '\\begin{itemize}', close: '\\end{itemize}', hasResumeItem: false };
const SPACING = /^(?:\s*\\vspace\*?\s*\{[^{}\r\n]*\})*/;
const SECTION_COMMAND = /^\\(?:section\*?|rSection|resumeSection)$/;
const SECTION_ENVIRONMENT = /^(?:rSection|resumeSection)$/;
const ROLE_COMMAND = /\\(?:resumeSubheading(?:Large)?|resumeProjectHeading|sub(?:sub)?section)\b/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const NORMALIZE_TITLE = (value) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function lineStart(source, offset) {
  return offset === 0 ? 0 : source.lastIndexOf('\n', offset - 1) + 1;
}

function beforeBanner(source, headingLine) {
  let position = headingLine;
  while (position > 0) {
    const previousLine = lineStart(source, position - 1);
    const text = source.slice(previousLine, position).trim();
    if (!/^%-{3,}(?:.*-{3,})?$/.test(text)) break;
    position = previousLine;
  }
  return position;
}

function trailingCommentsStart(source, start, end) {
  let firstComment = end;
  for (let current = end; current > start;) {
    const previous = lineStart(source, current - 1);
    if (previous < start) break;
    const line = source.slice(previous, current).trim();
    if (line && !line.startsWith('%')) break;
    if (line) firstComment = previous;
    current = previous;
  }
  return firstComment;
}

function onlyCommentsOrWhitespace(source) {
  return source.split(/\r?\n/).every((line) => /^[ \t]*(?:%|$)/.test(line));
}

// Confirm that a recognized heading is at document scope and that a cut cannot
// orphan a group, list, environment, or TeX conditional.
function topLevelSections(visible, start, end, sections) {
  const tokens = /\\(begin|end)\s*\{\s*([^{}\s]+)\s*\}|\\[A-Za-z@]+\*?|\\[^\r\n]|[{}]/g;
  const headings = new Map(sections.map((section) => [section.headerStart, section]));
  const scopes = [];
  let foundHeadings = 0;
  let declaringConditional = false;
  tokens.lastIndex = start;
  for (let token; (token = tokens.exec(visible)) && token.index < end;) {
    const [word, environmentEdge, environment] = token;
    const heading = headings.get(token.index);
    if (heading || SECTION_COMMAND.test(word) || (environmentEdge === 'begin' && SECTION_ENVIRONMENT.test(environment))) {
      if (!heading || scopes.length) return false;
      foundHeadings += 1;
      if (heading.wrapper && !heading.wrapperEnd) return false;
    }
    if (environmentEdge === 'begin') {
      scopes.push('environment:' + environment);
    } else if (environmentEdge === 'end') {
      if (scopes.pop() !== 'environment:' + environment) return false;
    } else if (word === '{' || word === '\\begingroup' || word === '\\bgroup') {
      scopes.push('group');
    } else if (word === '}' || word === '\\endgroup' || word === '\\egroup') {
      if (scopes.pop() !== 'group') return false;
    } else if (word === '\\newif') {
      declaringConditional = true;
    } else if (word.startsWith('\\if') && !['\\ifthenelse', '\\ifdef', '\\ifundef'].includes(word)) {
      if (!declaringConditional) scopes.push('conditional');
      declaringConditional = false;
    } else if (word === '\\fi') {
      if (scopes.pop() !== 'conditional') return false;
    } else {
      const list = /^\\(resume(?:Item|Sub[Hh]eading)List)(Start|End)$/.exec(word);
      if (list?.[2] === 'Start') scopes.push(list[1]);
      else if (list && scopes.pop() !== list[1]) return false;
    }
  }
  return foundHeadings === sections.length && scopes.length === 0;
}

function outerSections(latex, visible) {
  const controls = [...visible.matchAll(/(?<!\\)\\(begin|end)\s*\{document\}/g)];
  if (controls.length !== 2 || controls[0][1] !== 'begin' || controls[1][1] !== 'end') return null;
  const documentStart = controls[0].index + controls[0][0].length;
  const documentEnd = controls[1].index;
  const headings = resumeSections(latex, visible);
  if (!topLevelSections(visible, documentStart, documentEnd, headings)) return null;
  const sections = headings.map((heading) => {
    const start = lineStart(latex, heading.headerStart);
    const headingLine = /^[ \t]*$/.test(latex.slice(start, heading.headerStart)) ? start : heading.headerStart;
    return { ...heading, headingLine, removalStart: beforeBanner(latex, headingLine) };
  });
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index];
    const next = sections[index + 1];
    const limit = next?.removalStart ?? documentEnd;
    if (section.wrapper) {
      if (section.wrapperEnd > limit) return null;
      const following = latex.slice(section.wrapperEnd, limit);
      if (!next && !onlyCommentsOrWhitespace(following)) return null;
      section.contentEnd = section.wrapperEnd;
      section.sectionEnd = section.wrapperEnd + following.match(/^(?:[ \t]*\r?\n)*/)[0].length;
    } else {
      const end = trailingCommentsStart(latex, section.bodyStart, limit);
      section.contentEnd = section.bodyStart + latex.slice(section.bodyStart, end).trimEnd().length;
      section.sectionEnd = end;
    }
  }
  return { sections, documentEnd };
}

function appliedOwner(latex, sections, usage) {
  if (!usage) return undefined;
  if (usage.version === 2) {
    const label = NORMALIZE_TITLE(usage.label);
    const matches = sections.filter(({ title }) =>
      isResumeOverviewSection(title) && NORMALIZE_TITLE(plainExperienceText(title)) === label);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const slot = extractLatexSlots(latex).slots.find(({ id }) => id === usage.slotId);
  return slot && sections.find(({ bodyStart, bodyEnd }) => bodyStart <= slot.itemStart && slot.itemStart < bodyEnd);
}

export function inspectResumeSections(latex, fingerprint, usage) {
  const visible = stripLatexComments(latex, { maskLiterals: true });
  const layout = outerSections(latex, visible);
  if (!layout) return null;
  const owner = appliedOwner(latex, layout.sections, usage);
  if (usage && !owner) return null;
  const counts = new Map();
  for (const section of layout.sections) {
    section.title = plainLatexText(section.title);
    section.normalizedTitle = NORMALIZE_TITLE(section.title);
    counts.set(section.normalizedTitle, (counts.get(section.normalizedTitle) ?? 0) + 1);
    section.id = createHash('sha256').update(fingerprint + ':' + section.headerStart).digest('hex').slice(0, 24);
    if (section === owner) section.appliedExperience = usage.text;
  }
  const occurrences = new Map();
  for (const section of layout.sections) {
    const key = section.normalizedTitle;
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    const title = section.title || 'Untitled section';
    section.label = counts.get(key) > 1 ? title + ' (' + occurrence + ')' : title;
  }
  return { ...layout, visible };
}

export function describeResumeSections(latex, fingerprint, usage) {
  const layout = inspectResumeSections(latex, fingerprint, usage);
  if (!layout) return { editable: false, sections: [], reason: INVALID_LAYOUT };
  return {
    editable: true,
    sections: layout.sections.map(({ id, title, label, appliedExperience }) => ({
      id, title, label, ...(appliedExperience && { appliedExperience }),
    })),
  };
}

function leadingSpacing(visible, section) {
  return visible.slice(section.bodyStart, section.bodyEnd).match(SPACING)[0].trim();
}

function directListStyle(visible, section) {
  const body = visible.slice(section.bodyStart, section.bodyEnd);
  const spacing = body.match(SPACING)[0];
  const list = body.slice(spacing.length).trim();
  const custom = /^(\\resumeItemListStart)\b([\s\S]*)(\\resumeItemListEnd)$/.exec(list);
  const standard = /^(\\begin\s*\{itemize\}(?:[ \t]*\[[^\]\r\n]*])?)([\s\S]*)(\\end\s*\{itemize\})$/.exec(list);
  const match = custom || standard;
  if (!match) return null;
  const [, open, items, close] = match;
  if (/label\s*=\s*\{\s*}/.test(open) || ROLE_COMMAND.test(items) ||
      /\\(?:begin|end)\s*\{|\\resume(?:Item|Sub[Hh]eading)List(?:Start|End)\b/.test(items)) return null;
  const itemCommands = [...items.matchAll(/(?<!\\)\\(resumeItem|item)\b/g)];
  const item = itemCommands[0]?.[1];
  if (!item || itemCommands.some((match) => match[1] !== item) || /\\item\s*\[/.test(items)) return null;
  if (!/^\s*\\(?:resumeItem|item)\b/.test(items)) return null;
  return { open, close, hasResumeItem: item === 'resumeItem', spacing: spacing.trim() };
}

function listStyle(visible, sections, selected) {
  const ownStyle = selected && directListStyle(visible, selected);
  const directStyle = ownStyle || sections.map((section) => directListStyle(visible, section)).find(Boolean);
  const spacing = (selected && leadingSpacing(visible, selected)) || directStyle?.spacing || '';
  if (directStyle) return { ...directStyle, spacing };

  // A recognized macro pair may be shared by role lists even when there is
  // no direct list to copy. Use just the pair and a single-item command.
  if (/\\resumeItemListStart\b/.test(visible) && /\\resumeItemListEnd\b/.test(visible)) {
    return { open: '\\resumeItemListStart', close: '\\resumeItemListEnd', hasResumeItem: /\\resumeItem\b/.test(visible), spacing };
  }
  return { ...EMPTY_LIST_STYLE, spacing };
}

function checkedLine(value, message) {
  if (typeof value !== 'string' || !value.trim() || CONTROL_CHARACTER.test(value)) fail(400, message);
  return value.trim().normalize('NFC');
}

function sectionHeading(latex, donor, title) {
  if (donor?.wrapper) return '\\begin{' + donor.wrapper + '}{' + escapeText(title) + '}';
  const command = donor && latex.slice(donor.headerStart, donor.titleStart).match(/^\\[A-Za-z]+\*?/)?.[0];
  return (command || '\\section') + '{' + escapeText(title) + '}';
}

function sectionTex(latex, layout, selected, title, bullets, newline) {
  const donor = selected || layout.sections.at(-1);
  const style = listStyle(layout.visible, layout.sections, selected);
  const header = selected?.title === title
    ? latex.slice(selected.headerStart, selected.bodyStart)
    : sectionHeading(latex, donor, title);
  const lines = [header];
  if (style.spacing) lines.push(...style.spacing.split(/\r?\n/));
  lines.push(style.open);
  for (const bullet of bullets) {
    const escaped = escapeText(bullet);
    lines.push(style.hasResumeItem ? '  \\resumeItem{' + escaped + '}' : '  \\item ' + escaped);
  }
  lines.push(style.close);
  if (donor?.wrapper) {
    lines.push(latex.slice(donor.scopeEnd, donor.wrapperEnd));
  }
  return lines.join(newline);
}

export function applyResumeSectionChange(latex, fingerprint, usage, change) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) fail(400, 'Choose a section action.');
  const { action, sectionId, bullets } = change;
  if (!['add', 'replace', 'remove'].includes(action)) fail(400, 'Choose a section action.');
  const layout = inspectResumeSections(latex, fingerprint, usage);
  if (!layout) fail(422, INVALID_LAYOUT);
  const selected = action === 'add' ? null : layout.sections.find(({ id }) => id === sectionId);
  if (action !== 'add' && !selected) fail(400, 'Choose a section from the current draft.');
  const removesExperience = Boolean(selected?.appliedExperience);
  const changeSummary = [];
  if (removesExperience) changeSummary.push('Removed the applied experience “' + selected.appliedExperience + '”.');
  if (action === 'remove') {
    return {
      latex: latex.slice(0, selected.removalStart) + latex.slice(selected.sectionEnd),
      changeSummary: ['Removed “' + selected.title + '”.', ...changeSummary],
      removesExperience,
    };
  }

  const title = checkedLine(change.title, 'Enter a section title on one line.');
  if (layout.sections.some((section) => section !== selected && section.normalizedTitle === NORMALIZE_TITLE(title))) {
    fail(400, 'A different section already uses that title.');
  }
  if (!Array.isArray(bullets) || !bullets.length) fail(400, 'Enter at least one bullet.');
  const bulletLines = bullets.map((bullet) => checkedLine(bullet, 'Enter one plain-text bullet per line.'));
  const newline = latex.includes('\r\n') ? '\r\n' : '\n';
  const tex = sectionTex(latex, layout, selected, title, bulletLines, newline);
  if (selected) {
    const suffix = latex.slice(selected.contentEnd);
    const separator = /^\s/.test(suffix) ? '' : newline;
    return {
      latex: latex.slice(0, selected.headerStart) + tex + separator + suffix,
      changeSummary: [selected.title === title ? 'Replaced “' + title + '”.' : 'Replaced “' + selected.title + '” with “' + title + '”.', ...changeSummary],
      removesExperience,
    };
  }

  const position = layout.sections.at(-1)?.sectionEnd ?? layout.documentEnd;
  const before = latex.slice(0, position);
  const separator = before.endsWith(newline + newline) ? '' : before.endsWith(newline) ? newline : newline + newline;
  return {
    latex: before + separator + tex + newline + newline + latex.slice(position),
    changeSummary: ['Added “' + title + '”.'],
    removesExperience,
  };
}

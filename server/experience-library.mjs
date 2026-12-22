import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ExperienceLibraryError } from './experience-library-error.mjs';
import { validateExperienceRewrite } from './experience-rewrite.mjs';
import { stripLatexComments } from './latex-comments.mjs';
import { extractLatexSlots, findMatchingBrace, isInlineResumeLatex, isResumeOverviewSection, resumeSections } from './latex-slots.mjs';

const MAX_TEXT = 1200;
const MAX_ENTRIES = 300;
const MAX_CANDIDATES = 300;
const VERSION = 1;
const SOURCES = new Set(['chat', 'manual', 'active-resume', 'commented-resume']);
const WORDING_MODES = new Set(['polish', 'exact']);
const pendingWrites = new Map();
const COMMENT_LINE = /^[ \t]*%[^\r\n]*/gm;

function digest(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function normalize(value) {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function groupAt(text, offset) {
  if (text[offset] !== '{') return null;
  const end = findMatchingBrace(text, offset);
  return end < 0 ? null : { value: text.slice(offset + 1, end), after: end + 1 };
}

export function plainExperienceText(value) {
  // Keep the visible label of a link. Its hidden destination is not evidence.
  const links = /(?<!\\)\\(href|url)\s*\{/g;
  let head = 0;
  let text = '';
  for (let match; (match = links.exec(value));) {
    const destination = groupAt(value, links.lastIndex - 1);
    if (!destination) continue;
    const label = match[1] === 'href'
      ? groupAt(value, destination.after + value.slice(destination.after).match(/^\s*/)[0].length)
      : destination;
    if (!label) continue;
    text += value.slice(head, match.index) + label.value;
    head = label.after;
    links.lastIndex = head;
  }
  text += value.slice(head);
  return text
    .replace(/\\(['^~"=.])\s*(?:\{(\p{L})\}|(\p{L}))/gu, (_, accent, grouped, letter) =>
      ((grouped || letter) + ({ "'": '\u0301', '^': '\u0302', '~': '\u0303', '"': '\u0308', '=': '\u0304', '.': '\u0307' })[accent]).normalize('NFC'))
    .replace(/\\(?:textemdash|textendash|times|ldots|dots)\b/g, (command) => ({
      '\\textemdash': '—', '\\textendash': '–', '\\times': '×', '\\ldots': '…', '\\dots': '…',
    })[command])
    .replace(/\\[A-Za-z@]+\*?/g, '')
    .replace(/\\([%_#&${}])|[{}]/g, (_, escaped) => escaped || '')
    .replace(/\\\\|~/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function sectionHeadings(visible, section) {
  const body = visible.slice(section.bodyStart, section.bodyEnd);
  const pattern = /(?<!\\)\\(resumeSubheading(?:Large)?|resumeProjectHeading)\s*\{/g;
  const headings = Array.from(body.matchAll(pattern), (match) => {
    const args = [];
    let pos = match.index + match[0].length - 1;
    const count = match[1] === 'resumeProjectHeading' ? 2 : 3;
    for (let arg = 0; arg < count; arg += 1) {
      const group = groupAt(body, pos);
      if (!group) break;
      args.push(plainExperienceText(group.value));
      pos = group.after + body.slice(group.after).match(/^\s*/)[0].length;
    }
    const key = args.length === count && args[0]
      ? digest('role', normalize(section.title), ...args.map(normalize))
      : '';
    return { start: section.bodyStart + match.index, args, key };
  });
  for (const { start, args } of section.customRoles || []) {
    const fields = args.map(plainExperienceText).filter(Boolean);
    const key = fields.length ? digest('role', normalize(section.title), ...fields.map(normalize)) : '';
    headings.push({ start, args: fields, key, custom: true });
  }
  return headings.sort((a, b) => a.start - b.start);
}

function layout(masterTex) {
  const visible = stripLatexComments(masterTex, { maskLiterals: true });
  const sections = resumeSections(masterTex, visible).map((section) => {
    const display = plainExperienceText(section.title);
    return { ...section, title: display, headings: sectionHeadings(visible, { ...section, title: display }) };
  });
  const locate = (offset) => sections.find(({ bodyStart, bodyEnd }) => bodyStart <= offset && offset < bodyEnd);
  const headingAt = (section, offset) => section.headings.findLast(({ start }) => start < offset);
  const roleCounts = new Map();
  for (const { headings } of sections) {
    for (const { key } of headings) roleCounts.set(key, (roleCounts.get(key) || 0) + 1);
  }
  const slots = extractLatexSlots(masterTex).slots;
  const bullets = slots.flatMap((slot) => {
    if (slot.kind !== 'bullet') return [];
    const section = locate(slot.itemStart);
    if (!section) return [];
    const heading = headingAt(section, slot.itemStart);
    const text = plainExperienceText(visible.slice(slot.start, slot.end));
    const key = heading ? heading.key : digest('bullet', normalize(section.title), normalize(text));
    return [{ ...slot, section, heading, text, key }];
  });
  const plainCounts = new Map();
  for (const { heading, key } of bullets) {
    if (!heading) plainCounts.set(key, (plainCounts.get(key) || 0) + 1);
  }
  const targets = new Map();
  const overviewCounts = new Map();
  for (const section of sections.filter(({ title }) => isResumeOverviewSection(title))) {
    const name = normalize(section.title);
    overviewCounts.set(name, (overviewCounts.get(name) || 0) + 1);
  }
  const overviews = new Map();
  const overviewSections = new Set([
    ...bullets.filter(({ heading }) => !heading).map(({ section }) => section),
    ...slots.filter(({ kind }) => kind === 'intro').map(({ start }) => locate(start)),
  ]);
  for (const section of overviewSections) {
    if (!section || overviewCounts.get(normalize(section.title)) !== 1) continue;
    const key = digest('overview', normalize(section.title));
    overviews.set(section, key);
    const example = bullets.find((bullet) => bullet.section === section)?.text
      || plainExperienceText(slots.find((slot) => slot.kind === 'intro' && locate(slot.start) === section)?.content || '');
    targets.set(key, { key, label: section.title, kind: 'overview', sampleText: example.slice(0, 240) });
  }
  for (const { section, heading, text, key, id } of bullets) {
    const matches = heading ? roleCounts.get(key) : plainCounts.get(key);
    if (!text || !key || matches !== 1 || targets.has(key)) continue;
    const label = [section.title, ...(heading?.args || [text])].filter(Boolean).join(' · ');
    const overviewKey = !heading && overviews.get(section);
    targets.set(key, {
      key, label: label.slice(0, MAX_TEXT), slotId: id, sampleText: text.slice(0, 240),
      ...(!heading?.custom && heading?.args[0] ? { organization: heading.args[0] } : {}),
      ...(overviewKey ? { overviewKey } : {}),
    });
  }
  return { locate, headingAt, bullets, targets, overviews };
}

export function experienceTargets(masterTex) {
  return [...layout(masterTex).targets.values()];
}

function commentGroups(masterTex) {
  // Reveal regular line comments without promoting their contents to TeX.
  // A marker in a verbatim, comment or false conditional block stays masked.
  const markers = stripLatexComments(masterTex.replace(COMMENT_LINE, (line) => 'X' + ' '.repeat(line.length - 1)), {
    maskLiterals: true,
  });
  const groups = [];
  for (const line of masterTex.matchAll(COMMENT_LINE)) {
    if (markers[line.index] !== 'X') continue;
    const previous = groups.at(-1);
    const end = line.index + line[0].length;
    if (previous && /^\r?\n$/.test(masterTex.slice(previous.end, line.index))) previous.end = end;
    else groups.push({ start: line.index, end });
  }
  return groups;
}

function experienceCandidates(masterTex, { locate, headingAt, bullets, targets, overviews }) {
  const candidates = new Map();
  function append(text, targetKey, source, context) {
    if (!text || text.length > MAX_TEXT || candidates.size >= MAX_CANDIDATES) return;
    const id = digest('candidate', source, context, normalize(text));
    candidates.set(id, { id, text, targetKey, source });
  }
  for (const { text, key, section } of bullets) {
    append(text, targets.has(key) ? key : '', 'active-resume', key || normalize(section.title));
  }

  const eligibleSections = new Map();
  for (const { start, end } of commentGroups(masterTex)) {
    const section = locate(start);
    if (!section) continue;
    if (!eligibleSections.has(section)) {
      const probe = '\\section{' + section.title + '}\\resumeItem{Editable bullet.}';
      eligibleSections.set(section, extractLatexSlots(probe).slots.some(({ kind }) => kind === 'bullet'));
    }
    if (!eligibleSections.get(section)) continue;
    const block = masterTex.slice(start, Math.min(end, section.bodyEnd)).replace(/^([ \t]*)%/gm, '$1 ');
    const items = /^[ \t]*\\(begin[ \t]*\{(?:rSection|resumeSection)\}|[A-Za-z@]+)[ \t]*/gm;
    const heading = headingAt(section, start);
    const anchors = bullets.filter((bullet) => bullet.section === section);
    let key = heading?.key ?? (anchors.length === 1 ? anchors[0].key : overviews.get(section) || '');
    for (let match; (match = items.exec(block));) {
      const command = match[1];
      if (/^(?:section|rSection|resumeSection)$|^begin\s*\{/.test(command) || command === section.command) break;
      if (/^(?:resumeSubheading(?:Large)?|resumeProjectHeading)$/.test(command) ||
          section.customRoles?.some((role) => role.command === command)) {
        key = '';
        continue;
      }
      if (command !== 'resumeItem' && command !== 'item') continue;
      const itemStart = items.lastIndex;
      const braced = groupAt(block, itemStart);
      if (!braced && (command === 'resumeItem' || block[itemStart] === '[')) continue;
      if (braced) items.lastIndex = braced.after;
      const value = (braced?.value ?? block.slice(itemStart).split(/\r?\n/, 1)[0]).trim();
      if (!isInlineResumeLatex(value)) continue;
      const text = plainExperienceText(value);
      append(text, targets.has(key) ? key : '', 'commented-resume', key || normalize(section.title));
    }
  }
  return [...candidates.values()];
}

export { ExperienceLibraryError };

function entryView({ id, text, targetKey, source, wordingMode, formattedText }) {
  return {
    id, text, targetKey, source,
    ...(wordingMode ? { wordingMode } : {}),
    ...(formattedText ? { formattedText } : {}),
  };
}

function effectiveTarget(targets, key) {
  return targets.get(key)?.overviewKey || key;
}

function textForSave(value) {
  if (typeof value !== 'string' || value.length > MAX_TEXT ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) {
    throw new ExperienceLibraryError(`Provide plain experience text up to ${MAX_TEXT} characters.`);
  }
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) throw new ExperienceLibraryError('Enter an experience to save.');
  return text;
}

export class ExperienceLibrary {
  constructor({ dataDir }) {
    this.file = path.resolve(dataDir, 'experience-library.json');
  }

  async #read() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (data?.version !== VERSION || !data.masters ||
          typeof data.masters !== 'object' || Array.isArray(data.masters)) throw new Error('Invalid store.');
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: VERSION, masters: {} };
      throw new ExperienceLibraryError('Could not read the local experience library. Existing data was preserved.', 500);
    }
  }

  #profile(data, scope) {
    const profile = data.masters[scope] ?? { version: 0, entries: [] };
    if (!Number.isSafeInteger(profile.version) || profile.version < 0 || !Array.isArray(profile.entries) ||
        profile.entries.some((entry) => !entry || typeof entry.id !== 'string' ||
          typeof entry.text !== 'string' || typeof entry.targetKey !== 'string' || !SOURCES.has(entry.source) ||
          (entry.wordingMode !== undefined && !WORDING_MODES.has(entry.wordingMode)) ||
          (entry.formattedText !== undefined && typeof entry.formattedText !== 'string'))) {
      throw new ExperienceLibraryError('Could not read the saved experiences for this resume.', 500);
    }
    return profile;
  }

  async #write(data) {
    const temp = this.file + '.' + randomUUID() + '.tmp';
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, this.file);
    } catch {
      throw new ExperienceLibraryError('Could not save the local experience library. Existing data was preserved.', 500);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }

  #view(masterPath, masterTex, scope, profile, parsed = layout(masterTex)) {
    const { version, entries } = profile;
    const savedIds = new Set(entries.map(({ candidateId }) => candidateId).filter(Boolean));
    const savedFacts = new Set(entries.map(({ targetKey, text }) => digest(effectiveTarget(parsed.targets, targetKey), normalize(text))));
    return {
      master: path.basename(masterPath),
      revision: digest(scope, masterTex, version),
      entries: entries.map(entryView),
      candidates: experienceCandidates(masterTex, parsed).filter(({ id, targetKey, text }) =>
        !savedIds.has(id) && !savedFacts.has(digest(effectiveTarget(parsed.targets, targetKey), normalize(text)))),
      targets: [...parsed.targets.values()],
    };
  }

  async confirmed(masterPath) {
    if (!masterPath) return [];
    return this.#profile(await this.#read(), digest(path.resolve(masterPath))).entries.map(entryView);
  }

  async review(masterPath, masterTex) {
    if (!masterPath) return { master: null, revision: null, entries: [], candidates: [], targets: [] };
    const scope = digest(path.resolve(masterPath));
    const profile = this.#profile(await this.#read(), scope);
    return this.#view(masterPath, masterTex, scope, profile);
  }

  async mutate(masterPath, masterTex, input) {
    if (!masterPath || input?.master !== path.basename(masterPath)) {
      throw new ExperienceLibraryError('The selected resume changed. Reload the experience library and try again.', 409);
    }
    if (['id', 'candidateId', 'text', 'targetKey', 'source'].some((field) =>
      input[field] !== undefined && typeof input[field] !== 'string')) {
      throw new ExperienceLibraryError('Provide valid experience edit fields.');
    }
    if (input.formattedText !== undefined && input.formattedText !== null && typeof input.formattedText !== 'string') {
      throw new ExperienceLibraryError('Provide valid experience edit fields.');
    }
    if (input.wordingMode !== undefined && !WORDING_MODES.has(input.wordingMode)) {
      throw new ExperienceLibraryError('Choose polished or exact resume wording.');
    }
    const queued = pendingWrites.get(this.file) || Promise.resolve();
    const write = queued.catch(() => {}).then(async () => {
      const data = await this.#read();
      const scope = digest(path.resolve(masterPath));
      const profile = this.#profile(data, scope);
      if (input.revision !== digest(scope, masterTex, profile.version)) {
        throw new ExperienceLibraryError('The experience library changed. Reload it and try again.', 409);
      }
      const parsed = layout(masterTex);
      const { entries } = profile;
      const index = entries.findIndex(({ id }) => id === input.id);
      if (input.action === 'remove') {
        if (['candidateId', 'text', 'targetKey', 'source', 'wordingMode', 'formattedText'].some((field) => input[field] !== undefined)) {
          throw new ExperienceLibraryError('Choose whether to save or remove an experience.');
        }
        if (index < 0) throw new ExperienceLibraryError('The saved experience was not found.', 404);
        entries.splice(index, 1);
      } else if (input.action === 'save') {
        if (input.id !== undefined && index < 0) throw new ExperienceLibraryError('The saved experience was not found.', 404);
        if (input.id !== undefined && input.candidateId !== undefined) {
          throw new ExperienceLibraryError('Choose an existing experience or a resume candidate.');
        }
        const old = entries[index];
        const candidate = input.candidateId === undefined ? undefined :
          this.#view(masterPath, masterTex, scope, profile, parsed).candidates.find(({ id }) => id === input.candidateId);
        if (input.candidateId !== undefined && !candidate) throw new ExperienceLibraryError('The resume candidate is no longer available.', 409);
        if (input.source !== undefined && input.source !== 'manual' && input.source !== 'chat') {
          throw new ExperienceLibraryError('Choose a valid experience source.');
        }
        const text = textForSave(input.text ?? old?.text ?? candidate?.text);
        const targetKey = input.targetKey ?? old?.targetKey ?? candidate?.targetKey;
        if (!parsed.targets.has(targetKey)) throw new ExperienceLibraryError('Choose an available resume target.');
        const scopeKey = effectiveTarget(parsed.targets, targetKey);
        if (entries.some((entry) => entry !== old && effectiveTarget(parsed.targets, entry.targetKey) === scopeKey &&
            normalize(entry.text) === normalize(text))) throw new ExperienceLibraryError('That experience is already saved for the selected target.');
        if (!old && entries.length >= MAX_ENTRIES) throw new ExperienceLibraryError('Remove a saved experience to add another.');
        const source = old?.source ?? candidate?.source ?? input.source ?? 'manual';
        const saved = { id: old?.id ?? randomUUID(), text, targetKey, source };
        const wordingMode = input.wordingMode ?? old?.wordingMode;
        if (wordingMode) saved.wordingMode = wordingMode;
        if (wordingMode !== 'exact') {
          const sameNoteAndTarget = old?.text === text && old.targetKey === targetKey;
          if (typeof input.formattedText === 'string' && input.formattedText.trim()) {
            saved.formattedText = textForSave(input.formattedText);
            if (!sameNoteAndTarget || saved.formattedText !== old.formattedText) {
              validateExperienceRewrite({ text, formatted: saved.formattedText, target: parsed.targets.get(targetKey) });
            }
          } else if (input.formattedText === undefined && sameNoteAndTarget && old.formattedText) {
            saved.formattedText = old.formattedText;
          } else if (input.wordingMode === 'polish' || old?.formattedText ||
              (wordingMode === 'polish' && !sameNoteAndTarget)) {
            throw new ExperienceLibraryError('Format and review your resume bullet before saving.', 422);
          }
        }
        const candidateId = old?.candidateId ?? candidate?.id;
        if (candidateId) saved.candidateId = candidateId;
        if (old) entries[index] = saved;
        else entries.push(saved);
      } else {
        throw new ExperienceLibraryError('Choose whether to save or remove an experience.');
      }
      profile.version += 1;
      data.masters[scope] = profile;
      const result = this.#view(masterPath, masterTex, scope, profile, parsed);
      await this.#write(data);
      return result;
    });
    pendingWrites.set(this.file, write);
    try {
      return await write;
    } finally {
      if (pendingWrites.get(this.file) === write) pendingWrites.delete(this.file);
    }
  }
}

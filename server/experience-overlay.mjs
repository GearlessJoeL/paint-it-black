import { experienceResumeWording, experienceWordingMode } from '../extension/shared/experience-wording.js';
import { createHash } from 'node:crypto';
import { experienceTargets, plainExperienceText } from './experience-library.mjs';
import { applyLatexSlots, extractLatexSlots, hasNewRedactionPlaceholders, isInlineResumeLatex } from './latex-slots.mjs';
import { protectedJobEvidence, preservesJobEvidence } from './resume-edits.mjs';
import { applyStructuredEdits, describeStructuredEditDocument } from './structured-edit-document.mjs';

const TRAILER = '\n% paint-it-black-experience ';
const segmenter = new Intl.Segmenter('und', { granularity: 'word' });
const COMMON_WORDS = new Set((
  'and are can for from has have help job our role the their this was were will with work your ' +
  'new using used use resources resource also into onto over under within across through while where when what which that these those there here ' +
  'more most some such only other each every both all any well able make made take give keep good best real time full part high low long ' +
  'based related including include includes provide provides support supports ensure ensures enable enables deliver delivers ' +
  'create created build built develop developed working worked strong modern experience skills ability knowledge understanding exposure familiarity proficiency proven ' +
  'world global millions users user people company companies organization products product solutions solution features feature projects project ' +
  'systems system services service tools tool code software technical various multiple different several per via custom production scalable reliable end own ' +
  'teams team platform platforms applications application maintain maintained manage managed improve improved reduce reduced design designed ' +
  'une des les est pour dans avec qui que los las del para con por una sus'
).split(' '));

function words(text) {
  return new Set([...segmenter.segment(text.normalize('NFKC').toLowerCase())]
    .filter(({ segment, isWordLike }) => isWordLike && /\p{L}/u.test(segment) && segment.length >= 2 && !COMMON_WORDS.has(segment))
    .map(({ segment }) => segment));
}

function literalLatex(text) {
  const commands = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
  return text.replace(/[\\~^%&#_${}]/g, (character) => commands[character] ?? `\\${character}`);
}

const overviewIdentity = (label) => label.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const sourceHash = (latex) => createHash('sha256').update(latex).digest('hex');

function overviewAnchor(latex, label) {
  const { sections, targets } = describeStructuredEditDocument(latex);
  const sectionsWithName = sections.filter(({ kind, name }) => kind === 'overview' && overviewIdentity(name) === overviewIdentity(label));
  if (sectionsWithName.length !== 1) return null;
  const matches = targets.filter(({ id, operation }) => operation === 'append_bullet' && sectionsWithName[0].targetIds.includes(id));
  return matches.length === 1 ? matches[0] : null;
}

function renderOverviewAppend(latex, anchor, text) {
  try {
    return applyStructuredEdits(latex, { operations: [{ operation: 'append_bullet', targetId: anchor.id, text }] }).latex;
  } catch {
    return null;
  }
}

function restoreOverviewAppend(source, usage) {
  const { start, length, baseHash, targetKey, label, text } = usage;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 ||
      start + length > source.length || typeof label !== 'string' || typeof text !== 'string') throw new Error();
  const base = source.slice(0, start) + source.slice(start + length);
  const owner = experienceTargets(base).find(({ key, kind }) => key === targetKey && kind === 'overview');
  const anchor = owner && overviewIdentity(owner.label) === overviewIdentity(label) && overviewAnchor(base, label);
  if (!anchor || sourceHash(base) !== baseHash || renderOverviewAppend(base, anchor, text) !== source) throw new Error();
  return { latex: base, usage };
}

function appendOverview({ latex, target, entry, previous }) {
  if (!experienceTargets(latex).some(({ key, kind }) => key === target.key && kind === 'overview')) return null;
  const anchor = overviewAnchor(latex, target.label);
  if (!anchor) return null;
  if (previous) {
    const priorAnchor = overviewAnchor(previous.latex, target.label);
    if (previous.usage.version !== 2 || previous.usage.targetKey !== target.key || priorAnchor?.text !== anchor.text) return null;
  }
  const updated = renderOverviewAppend(latex, anchor, entry.text);
  if (!updated || updated.length <= latex.length) return null;
  let start = 0;
  while (start < latex.length && latex[start] === updated[start]) start += 1;
  const length = updated.length - latex.length;
  if (updated.slice(start + length) !== latex.slice(start)) return null;
  const { id, text, source, targetKey } = entry;
  return {
    latex: updated,
    usage: { version: 2, id, text, source, targetKey, label: target.label, start, length, baseHash: sourceHash(latex) },
  };
}

function addTrailer(latex, usage) {
  const encoded = Buffer.from(JSON.stringify(usage), 'utf8').toString('base64url');
  return encoded.length <= 48000 ? { latex: latex + TRAILER + encoded, usage } : null;
}

// A preamble change shifts appended overview bullets. Slot replacements are
// anchored by bullet ID and keep their original marker. Verify both against
// the restyled underlying TeX before the new source can be saved.
export function rebaseExperiencePreamble(styled, previous, expected) {
  const { usage, latex } = previous;
  if (!usage) return null;
  if (usage.version === 2) {
    const offset = styled.lastIndexOf(TRAILER);
    if (offset < 0) return null;
    const moved = addTrailer(styled.slice(0, offset), {
      ...usage, start: usage.start + expected.length - latex.length, baseHash: sourceHash(expected),
    });
    if (!moved) return null;
    styled = moved.latex + styled.slice(styled.trimEnd().length);
  }
  const check = unwrapExperience(styled);
  return check.usage?.id === usage.id && check.latex === expected ? styled : null;
}

// Recover the underlying draft before it can reach a model prompt.
export function unwrapExperience(latex) {
  const offset = latex.lastIndexOf(TRAILER);
  if (offset < 0) return { latex, usage: null };
  try {
    const encoded = latex.slice(offset + TRAILER.length).trim();
    if (!/^[\w-]{1,48000}$/.test(encoded)) throw new Error();
    const usage = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const source = latex.slice(0, offset);
    if (usage.version === 2) return restoreOverviewAppend(source, usage);
    if (usage.version !== undefined) throw new Error();
    const slot = extractLatexSlots(source).slots.find(({ id }) => id === usage.slotId);
    if (!slot || slot.kind !== 'bullet' || slot.label !== usage.label ||
        slot.content !== literalLatex(usage.text) || typeof usage.original !== 'string' ||
        !isInlineResumeLatex(usage.original.trim())) throw new Error();
    return {
      latex: source.slice(0, slot.start) + usage.original + source.slice(slot.end),
      usage,
    };
  } catch {
    throw new Error('Could not recover the editable draft. Regenerate from the master resume or restore an earlier version.');
  }
}

export function overlayExperience({ entries, masterLatex, latex, companyName, jobDescription = '', previous, protectedSlotIds = null }) {
  if (!entries.length || (previous && !previous.usage)) return null;
  const targets = new Map(experienceTargets(masterLatex).map((target) => [target.key, target]));
  const original = extractLatexSlots(masterLatex).slots.filter(({ kind }) => kind === 'bullet');
  const bullets = extractLatexSlots(latex).slots.filter(({ kind }) => kind === 'bullet');
  const slotsMatch = original.length === bullets.length && original.every((slot, index) => slot.label === bullets[index].label);

  const jobWords = words(jobDescription.slice(0, 14_000));
  const activeText = new Set(original.map(({ content }) => plainExperienceText(content)));
  const currentText = new Set(bullets.map(({ content }) => overviewIdentity(plainExperienceText(content))));
  const previousSlot = previous?.usage.slotId && extractLatexSlots(previous.latex).slots.find(({ id }) => id === previous.usage.slotId);
  const relevantEvidence = protectedJobEvidence(latex, { companyName, jobDescription });
  const candidates = [];
  for (const saved of entries) {
    const target = targets.get(saved.targetKey);
    if (!target || (previous && (previous.usage.id !== saved.id || previous.usage.targetKey !== saved.targetKey))) continue;
    const text = experienceResumeWording(saved, target);
    if (!text || activeText.has(text)) continue;
    const entry = { ...saved, text };
    const score = [...words(entry.text)].filter((word) => jobWords.has(word)).length;
    if (!previous && score < 2) continue;
    if (target.kind === 'overview') {
      if (!currentText.has(overviewIdentity(entry.text))) candidates.push({ entry, target, score });
      continue;
    }
    const replaySlots = previousSlot ? bullets.filter(({ label, content }) =>
      label === previousSlot.label && content === previousSlot.content) : [];
    const slot = previous ? (replaySlots.length === 1 ? replaySlots[0] : null) :
      (slotsMatch && bullets.find(({ id }) => id === target.slotId));
    if (!slot || protectedSlotIds?.has(slot.id) || !preservesJobEvidence(entry.text, relevantEvidence.get(slot.id))) continue;
    if (!previous) {
      const slotScore = [...words(plainExperienceText(slot.content))].filter((word) => jobWords.has(word)).length;
      if (score < slotScore) continue;
    }
    candidates.push({ entry, slot, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const { entry, slot, target } of candidates) {
    if (target) {
      const added = appendOverview({ latex, target, entry, previous });
      const overlaid = added && addTrailer(added.latex, added.usage);
      if (overlaid) return overlaid;
      continue;
    }
    const replacement = literalLatex(entry.text);
    if (slot.content === replacement || hasNewRedactionPlaceholders(slot.content, replacement)) continue;
    const updated = applyLatexSlots(latex, [{ id: slot.id, latex: replacement }]);
    if (!updated.appliedCount) continue;
    const usage = {
      id: entry.id, text: entry.text, source: entry.source, targetKey: entry.targetKey,
      slotId: slot.id, label: slot.label, original: latex.slice(slot.start, slot.end),
    };
    const overlaid = addTrailer(updated.latex, usage);
    if (overlaid) return overlaid;
  }
  return null;
}

export function matchesSavedExperience(entry, snapshot) {
  return entry.id === snapshot.id && entry.targetKey === snapshot.targetKey && entry.text === snapshot.text &&
    experienceWordingMode(entry) === experienceWordingMode(snapshot) &&
    (entry.formattedText || '') === (snapshot.formattedText || '');
}

export function experienceProvenance(usage) {
  if (!usage) return null;
  const { id, text, source, label } = usage;
  return { id, text, source, label };
}

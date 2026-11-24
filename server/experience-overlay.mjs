import { experienceTargets, plainExperienceText } from './experience-library.mjs';
import { applyLatexSlots, extractLatexSlots, hasNewRedactionPlaceholders, isInlineResumeLatex } from './latex-slots.mjs';

const TRAILER = '\n% paint-it-black-experience ';
const segmenter = new Intl.Segmenter('und', { granularity: 'word' });
const COMMON_WORDS = new Set('and are can for from has have help job our role the their this was were will with work your une des les est pour dans avec qui que los las del para con por una sus'.split(' '));

function words(text) {
  return new Set([...segmenter.segment(text.normalize('NFKC').toLowerCase())]
    .filter(({ segment, isWordLike }) => isWordLike && /\p{L}/u.test(segment) && segment.length >= 2 && !COMMON_WORDS.has(segment))
    .map(({ segment }) => segment));
}

function literalLatex(text) {
  const commands = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
  return text.replace(/[\\~^%&#_${}]/g, (character) => commands[character] ?? `\\${character}`);
}

// Drafts carry the exact pre-insertion slot text so future prompts can use the
// underlying draft even after the confirmed experience is edited or removed.
export function unwrapExperience(latex) {
  const offset = latex.lastIndexOf(TRAILER);
  if (offset < 0) return { latex, usage: null };
  try {
    const encoded = latex.slice(offset + TRAILER.length).trim();
    if (!/^[\w-]{1,48000}$/.test(encoded)) throw new Error();
    const usage = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const source = latex.slice(0, offset);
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

export function overlayExperience({ entries, masterLatex, latex, jobDescription, previous }) {
  if (!entries.length || (previous && !previous.usage)) return null;
  const targets = new Map(experienceTargets(masterLatex).map((target) => [target.key, target]));
  const original = extractLatexSlots(masterLatex).slots.filter(({ kind }) => kind === 'bullet');
  const bullets = extractLatexSlots(latex).slots.filter(({ kind }) => kind === 'bullet');
  if (original.length !== bullets.length || original.some((slot, index) => slot.label !== bullets[index].label)) {
    return null;
  }

  const jobWords = words(jobDescription.slice(0, 14_000));
  const activeText = new Set(original.map(({ content }) => plainExperienceText(content)));
  const previousSlot = previous && extractLatexSlots(previous.latex).slots.find(({ id }) => id === previous.usage.slotId);
  const candidates = [];
  for (const entry of entries) {
    const target = targets.get(entry.targetKey);
    const slot = bullets.find(({ id }) => id === target?.slotId);
    if (!slot || activeText.has(entry.text)) continue;
    if (previous) {
      if (previous.usage.id !== entry.id || previous.usage.slotId !== slot.id) continue;
      if (slot.content !== previousSlot?.content) continue;
    }
    const score = [...words(entry.text)].filter((word) => jobWords.has(word)).length;
    if (previous || score >= 2) candidates.push({ entry, slot, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const { entry, slot } of candidates) {
    const replacement = literalLatex(entry.text);
    if (slot.content === replacement || hasNewRedactionPlaceholders(slot.content, replacement)) continue;
    const updated = applyLatexSlots(latex, [{ id: slot.id, latex: replacement }]);
    if (!updated.appliedCount) continue;
    const usage = {
      id: entry.id, text: entry.text, source: entry.source, targetKey: entry.targetKey,
      slotId: slot.id, label: slot.label, original: latex.slice(slot.start, slot.end),
    };
    const encoded = Buffer.from(JSON.stringify(usage), 'utf8').toString('base64url');
    if (encoded.length > 48000) continue;
    return { latex: updated.latex + TRAILER + encoded, usage };
  }
  return null;
}

export function experienceProvenance(usage) {
  if (!usage) return null;
  const { id, text, source, label } = usage;
  return { id, text, source, label };
}

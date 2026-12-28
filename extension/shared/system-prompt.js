export const MAX_SYSTEM_PROMPT_LENGTH = 8000;

export const DEFAULT_SYSTEM_PROMPT = [
  '- Prioritize the job posting’s core responsibilities and required qualifications first, then use preferred qualifications to break ties.',
  '- Highlight experience using the target employer’s products, tools, and terminology when the candidate’s resume already supports it.',
  '- Open rewritten bullets with concrete action verbs and frame work around measurable outcomes and specific execution rather than passive duties.',
  '- Keep bullets concise (around 35 words or fewer, fitting cleanly in 1–2 lines), focused on one contribution each, and avoid first-person pronouns, em dashes, and generic buzzwords.',
  '- Leave already strong, relevant bullets alone when a rewrite adds little value.',
  '- Match the resume’s existing language, tone, and tense in edits unless explicitly asked to translate.',
].join('\n');

const DISALLOWED_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

export function normalizeSystemPrompt(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(DISALLOWED_CONTROL_CHARS, '')
    .trim()
    .slice(0, MAX_SYSTEM_PROMPT_LENGTH);
}

export function isCustomSystemPrompt(value) {
  const normalized = normalizeSystemPrompt(value);
  return Boolean(normalized && normalized !== DEFAULT_SYSTEM_PROMPT);
}

export function storedSystemPrompt(value) {
  const normalized = normalizeSystemPrompt(value);
  return normalized && normalized !== DEFAULT_SYSTEM_PROMPT ? normalized : '';
}

export function resolveSystemPrompt(value) {
  const custom = storedSystemPrompt(value);
  return custom || DEFAULT_SYSTEM_PROMPT;
}

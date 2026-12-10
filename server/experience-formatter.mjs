import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AntigravityIsolationError } from './agents/private-resume.mjs';
import { ExperienceLibraryError } from './experience-library-error.mjs';
import { validateExperienceRewrite } from './experience-rewrite.mjs';

export { validateExperienceRewrite } from './experience-rewrite.mjs';

const MAX_TEXT = 1200;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const SETTING_FIELDS = ['agentId', 'model', 'effort', 'apiProvider', 'apiKey', 'apiBaseUrl'];
const API_PROVIDERS = new Set(['openai', 'openrouter', 'anthropic', 'gemini', 'local']);

const FORMAT_EXPERIENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { formatted: { type: 'string' } },
  required: ['formatted'],
};

function validateInputText(value) {
  if (typeof value !== 'string' || value.length > MAX_TEXT || CONTROL_CHARS.test(value)) {
    throw new ExperienceLibraryError(`Provide plain experience text up to ${MAX_TEXT} characters.`);
  }
  const text = value.replace(/\s+/gu, ' ').trim();
  if (!text) throw new ExperienceLibraryError('Enter an experience to format.');
  return text;
}

function cleanFormattedText(value) {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) {
    throw new ExperienceLibraryError('The AI backend returned invalid formatting. Try again or refine in chat.', 502);
  }
  let cleaned = value.replace(/\s+/gu, ' ').trim().replace(/^(?:[-*•–—]\s+)+/u, '').trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned || cleaned.length > MAX_TEXT) {
    throw new ExperienceLibraryError('The AI backend could not format this note into a resume bullet. Edit your note or refine in chat.', 502);
  }
  return cleaned;
}

function buildPrompt(text, target = {}) {
  const lines = [
    'Reorganize the user experience note below into one concise, well-structured, resume-ready bullet point.',
    'Use no tools and return JSON matching {"formatted": "..."} only.',
    '',
    'Rules:',
    '- Preserve every stated fact, tool, metric, and scope. Never invent metrics, outcomes, tools, employers, or leadership/ownership claims.',
    '- Keep contribution boundaries faithful (for example, "helped" or "assisted" remains collaborative rather than sole ownership).',
    '- Use the target and sample bullet for placement and style only. They are not sources of facts about the user note.',
    '- Remove first-person pronouns ("I", "we", "my", "our"), conversational filler, and meta-instructions (such as "add this to my resume").',
    '- Match the language and style of the sample bullet when provided. Preserve the timing and completion status stated in the note; use the sample tense only when compatible. Otherwise use past-tense action verbs for completed work.',
    '- Return plain text only: no Markdown, no LaTeX, no leading bullet characters, and no surrounding quotes.',
  ];
  const context = [];
  if (typeof target.label === 'string' && target.label.trim()) context.push(`Target: ${target.label.trim()}`);
  if (typeof target.organization === 'string' && target.organization.trim()) context.push(`Organization: ${target.organization.trim()}`);
  if (typeof target.kind === 'string' && target.kind.trim()) context.push(`Section kind: ${target.kind.trim()}`);
  if (typeof target.sampleText === 'string' && target.sampleText.trim()) context.push(`Sample bullet style: ${target.sampleText.trim()}`);
  if (context.length) {
    lines.push('', ...context);
  }
  lines.push('', `User note: ${text}`);
  return lines.join('\n');
}

function backendFailureMessage(error, agentId) {
  const isApi = agentId === 'api';
  const isAgy = agentId === 'antigravity';
  const detail = String(error?.message || '');
  if (error instanceof AntigravityIsolationError) return error.message;
  if (error?.code === 'AUTH_REQUIRED' || /\b(HTTP (401|403)|unauthori[sz]ed|unauthenticated|not signed in)\b/i.test(detail)) {
    if (isApi) return 'The API rejected the credentials. Check the API key in Settings.';
    if (isAgy) return 'Antigravity could not authenticate. Open the Antigravity CLI (agy) in your terminal, sign in, and try again.';
    return 'Sign in to the selected CLI in your terminal, then try again.';
  }
  if (!isApi && (/\b(ENOENT|EACCES|EPERM)\b/i.test(detail) || ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code))) {
    return isAgy
      ? 'The companion could not start Antigravity CLI (agy). Check that it runs in your terminal, then restart the companion.'
      : 'Could not start the selected CLI. Check that it runs in your terminal, then restart the companion.';
  }
  if (/\b(HTTP 429|resource_exhausted|rate.limit|quota)\b/i.test(detail)) {
    return isAgy
      ? 'Antigravity is rate limited or out of quota. Wait or choose another model in Settings.'
      : 'The backend is rate limited or out of quota. Check your plan or try again later.';
  }
  if (/\b(HTTP 404|model[_ ]not[_ ]found|unknown model|unsupported model|invalid model|no endpoints found)\b/i.test(detail) ||
      /\bmodel\b[^\n]{0,70}\b(not found|not supported|not available|does not exist)\b/i.test(detail)) {
    return 'The selected model or endpoint was unavailable. Check the model in Settings and try again.';
  }
  if (isApi && (error instanceof TypeError || /\b(ECONNREFUSED|ENOTFOUND)\b/i.test(detail))) {
    return 'Could not reach the API endpoint. Check its URL and that the server is running.';
  }
  if (/\b(deadline.exceeded|timed? out|timeout)\b/i.test(detail)) {
    return 'Formatting timed out. Try again or choose a faster model.';
  }
  return 'Could not format the experience with the selected AI backend. Check Settings or use your exact wording.';
}

export async function formatExperienceWithAgent(registry, input, signal) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      SETTING_FIELDS.some((key) => input[key] !== undefined && typeof input[key] !== 'string')) {
    throw new ExperienceLibraryError('Provide valid experience formatting settings.');
  }
  const text = validateInputText(input.text);
  const {
    agentId = '', model = '', effort = '', apiProvider = '', apiKey = '', apiBaseUrl = '', target = {},
  } = input;

  const agent = registry?.get?.(agentId);
  if (!agent?.runStructuredPrompt) {
    throw new ExperienceLibraryError('Choose an available AI backend in Settings before formatting.');
  }
  if (model.length > 512 || /[\u0000-\u001f\u007f]/.test(model) ||
      (agentId !== 'api' && model.startsWith('-')) || (effort && !/^[a-z][a-z0-9-]{0,23}$/i.test(effort))) {
    throw new ExperienceLibraryError('Choose a valid model and reasoning effort in Settings.');
  }
  if (agentId === 'api' && apiProvider && !API_PROVIDERS.has(apiProvider)) {
    throw new ExperienceLibraryError('Choose a supported API provider in Settings.');
  }

  signal?.throwIfAborted();
  const prompt = buildPrompt(text, target);
  const options = {
    prompt,
    schema: FORMAT_EXPERIENCE_SCHEMA,
    model,
    effort,
    ...(signal ? { signal } : {}),
  };

  let response;
  if (agentId === 'api') {
    try {
      response = await agent.runStructuredPrompt({
        ...options,
        apiConfig: { provider: apiProvider, apiKey, baseUrl: apiBaseUrl },
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw new ExperienceLibraryError(backendFailureMessage(error, agentId), 502);
    }
  } else {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-experience-format-'));
    try {
      signal?.throwIfAborted();
      response = await agent.runStructuredPrompt({ ...options, cwd, privateResume: true });
    } catch (error) {
      signal?.throwIfAborted();
      throw new ExperienceLibraryError(backendFailureMessage(error, agentId), 502);
    } finally {
      await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  signal?.throwIfAborted();
  const formatted = cleanFormattedText(response?.data?.formatted);
  validateExperienceRewrite({ text, formatted, target });
  return { formatted };
}

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AntigravityIsolationError } from './agents/private-resume.mjs';

const CONNECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};
const CONNECTION_PROMPT = 'This is a connection test. Use no tools. Return exactly {"ok":true}.';
const SETTING_FIELDS = ['agentId', 'model', 'effort', 'apiProvider', 'apiKey', 'apiBaseUrl'];
const API_PROVIDERS = new Set(['openai', 'openrouter', 'anthropic', 'gemini', 'local']);

export class ConnectionTestError extends Error {}

function failureMessage(error, agentId) {
  const isApi = agentId === 'api';
  const isAgy = agentId === 'antigravity';
  const detail = String(error?.message || '');
  if (error instanceof AntigravityIsolationError) return error.message;
  if (error?.code === 'AUTH_REQUIRED' || /\b(HTTP (401|403)|unauthori[sz]ed|unauthenticated|not signed in)\b/i.test(detail)) {
    if (isApi) return 'The API rejected the credentials. Check the API key in Settings.';
    if (isAgy) return 'Antigravity could not authenticate. Open the Antigravity CLI (agy) in your terminal, sign in, and test again.';
    return 'Sign in to the selected CLI in your terminal, then try again.';
  }
  if (!isApi && (/\b(ENOENT|EACCES|EPERM)\b/i.test(detail) || ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code))) {
    return isAgy
      ? 'The companion could not start Antigravity CLI (agy). Check that it runs in your terminal, then restart the companion.'
      : 'Could not start the selected CLI. Check that it runs in your terminal, then restart the companion.';
  }
  if (isAgy && /--settings:|unknown (?:flag|option)|flag[s]? provided but not defined/i.test(detail)) {
    return 'Antigravity rejected the companion’s CLI options. Update Paint It Black and Antigravity CLI, then restart the companion.';
  }
  if (isAgy && /\bsandbox\b[^\n]{0,100}(failed|unavailable|not supported|denied|cannot)|failed[^\n]{0,70}\bsandbox\b/i.test(detail)) {
    return 'Antigravity could not start its sandbox. Check that agy runs on the system hosting the companion, or select another backend.';
  }
  if (/\b(HTTP 429|resource_exhausted|rate.limit|quota)\b/i.test(detail)) {
    return isAgy
      ? 'Antigravity is rate limited or out of quota. Check your usage in the Antigravity CLI, then wait or try another model.'
      : 'The backend is rate limited or out of quota. Check your plan or try again later.';
  }
  if (isAgy && /invalid effort|has no [^\n]{0,30} effort|effort isn.t adjustable/i.test(detail)) {
    return 'Antigravity rejected this reasoning effort. Choose another effort offered for that model, then test again.';
  }
  if (/\b(HTTP 404|model[_ ]not[_ ]found|unknown model|unsupported model|invalid model|no endpoints found)\b/i.test(detail) ||
      /\bmodel\b[^\n]{0,70}\b(not found|not supported|not available|does not exist)\b/i.test(detail)) {
    return isAgy
      ? 'Antigravity rejected the selected model. Reconnect to refresh the model list, then pick a listed model and test again.'
      : 'The selected model or endpoint was unavailable. Check the model and connection settings.';
  }
  if (/\b(multiple models|reported no models|Enter a model ID|private IP address)\b/i.test(detail)) {
    return 'Select or enter a model ID for this endpoint and try again.';
  }
  if (isApi && (error instanceof TypeError || /\b(ECONNREFUSED|ENOTFOUND)\b/i.test(detail))) {
    return 'Could not reach the API endpoint. Check its URL and that the server is running.';
  }
  if (/\b(deadline.exceeded|timed? out|timeout)\b/i.test(detail)) {
    return 'The backend timed out. Try a lower reasoning effort or test again later.';
  }
  if (error?.code === 'AGY_INVALID_RESPONSE') {
    return 'Antigravity responded, but the test could not read its answer. Try another model or update the Antigravity CLI.';
  }
  if (isAgy) return 'Antigravity started but could not complete the test. Try Antigravity CLI default, or open agy in your terminal to check its status.';
  return 'The selected backend could not complete the test. Check the model and connection settings.';
}

export async function testAgentConnection(registry, input, signal) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      SETTING_FIELDS.some((key) => input[key] !== undefined && typeof input[key] !== 'string')) {
    throw new ConnectionTestError('Provide an AI backend and its connection settings.');
  }
  const { agentId = '', model = '', effort = '', apiProvider = '', apiKey = '', apiBaseUrl = '' } = input;
  const agent = registry.get(agentId);
  if (!agent?.runStructuredPrompt) {
    throw new ConnectionTestError('Choose an available AI backend.');
  }
  if (model.length > 512 || /[\u0000-\u001f\u007f]/.test(model) ||
      (agentId !== 'api' && model.startsWith('-')) || (effort && !/^[a-z][a-z0-9-]{0,23}$/i.test(effort))) {
    throw new ConnectionTestError('Choose a valid model and reasoning effort.');
  }
  if (agentId === 'api' && apiProvider && !API_PROVIDERS.has(apiProvider)) {
    throw new ConnectionTestError('Choose a supported API provider.');
  }

  signal.throwIfAborted();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-connection-'));
  try {
    signal.throwIfAborted();
    let response;
    try {
      response = await agent.runStructuredPrompt({
        prompt: CONNECTION_PROMPT,
        schema: CONNECTION_SCHEMA,
        model,
        effort,
        ...(agentId === 'api' ? { apiConfig: { provider: apiProvider, apiKey, baseUrl: apiBaseUrl } } : {}),
        cwd,
        signal,
        connectionTest: true,
      });
    } catch (error) {
      signal.throwIfAborted();
      // Backend errors can contain credentials or remote response bodies.
      throw new ConnectionTestError(failureMessage(error, agentId));
    }
    signal.throwIfAborted();
    if (response?.data?.ok !== true) {
      throw new ConnectionTestError('The selected model replied in an unexpected format. Select another model and test again.');
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

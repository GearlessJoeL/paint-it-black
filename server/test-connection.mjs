import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CONNECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};
const CONNECTION_PROMPT = 'This is a connection test. Use no tools. Return exactly {"ok":true}.';
const SETTING_FIELDS = ['agentId', 'model', 'effort', 'apiProvider', 'apiKey', 'apiBaseUrl'];
const API_PROVIDERS = new Set(['openai', 'openrouter', 'anthropic', 'gemini', 'local']);

function failureMessage(error, agentId) {
  const isApi = agentId === 'api';
  const detail = String(error?.message || '');
  if (error?.code === 'AUTH_REQUIRED' || /\b(HTTP (401|403)|unauthori[sz]ed|not signed in)\b/i.test(detail)) {
    return isApi
      ? 'The API rejected the credentials. Check the API key in Settings.'
      : 'Sign in to the selected CLI in your terminal, then try again.';
  }
  if (error?.code === 'ENOENT' || /\bENOENT\b/i.test(detail)) {
    return 'Could not start the selected CLI. Check that it is installed and restart the companion if needed.';
  }
  if (/\b(HTTP 429|rate.limit|quota)\b/i.test(detail)) {
    return 'The backend is rate limited or out of quota. Check your plan or try again later.';
  }
  if (/\b(HTTP 404|model[_ ]not[_ ]found|unknown model|unsupported model|invalid model|no endpoints found)\b/i.test(detail) ||
      /\bmodel\b[^\n]{0,70}\b(not found|not supported|not available|does not exist)\b/i.test(detail)) {
    return 'The selected model or endpoint was unavailable. Check the model and connection settings.';
  }
  if (/\b(multiple models|reported no models|Enter a model ID|private IP address)\b/i.test(detail)) {
    return 'Select or enter a model ID for this endpoint and try again.';
  }
  if (error instanceof TypeError || /\b(ECONNREFUSED|ENOTFOUND)\b/i.test(detail)) {
    return 'Could not reach the API endpoint. Check its URL and that the server is running.';
  }
  return 'The selected backend could not complete the test. Check the model and connection settings.';
}

export async function testAgentConnection(registry, input, signal) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      SETTING_FIELDS.some((key) => input[key] !== undefined && typeof input[key] !== 'string')) {
    throw new Error('Provide an AI backend and its connection settings.');
  }
  const { agentId = '', model = '', effort = '', apiProvider = '', apiKey = '', apiBaseUrl = '' } = input;
  const agent = registry.get(agentId);
  if (!agent?.runStructuredPrompt) {
    throw new Error('Choose an available AI backend.');
  }
  if (model.length > 512 || /[\u0000-\u001f\u007f]/.test(model) ||
      (agentId !== 'api' && model.startsWith('-')) || (effort && !/^[a-z][a-z0-9-]{0,23}$/i.test(effort))) {
    throw new Error('Choose a valid model and reasoning effort.');
  }
  if (agentId === 'api' && apiProvider && !API_PROVIDERS.has(apiProvider)) {
    throw new Error('Choose a supported API provider.');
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
      throw new Error(failureMessage(error, agentId));
    }
    signal.throwIfAborted();
    if (response?.data?.ok !== true) {
      throw new Error('The selected model did not return a valid test response.');
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

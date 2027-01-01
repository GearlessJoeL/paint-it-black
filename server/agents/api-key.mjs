import { isIPv4 } from 'node:net';
import { createHash } from 'node:crypto';
import { extractJsonObject } from './antigravity.mjs';
import { postLocalInference, qwenCompletion } from './local-inference.mjs';
import { assertInferencePolicy, checkOllamaCloudDisabled, configuredOllamaOrigin, findWarmOllamaModel, listVerifiedOllamaModels, verifyOllamaModel } from './inference-policy.mjs';

const SESSION_IDLE_TTL_MS = 10 * 60_000;
const MAX_SESSIONS = 6;
const MAX_TURNS_PER_SESSION = 12;
const LOCAL_CHECK_SCHEMA = { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } };

export const API_PROVIDER_DEFAULTS = {
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true,
    envVar: 'OPENAI_API_KEY',
    models: [
      { id: 'gpt-4o-mini', label: 'gpt-4o-mini (Fast & low cost)' },
      { id: 'gpt-4o', label: 'gpt-4o (Balanced)' },
      { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini (Fast)' },
      { id: 'gpt-4.1', label: 'gpt-4.1 (Strong)' },
      { id: 'o4-mini', label: 'o4-mini (Reasoning)' },
    ],
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-2.5-flash',
    requiresKey: true,
    envVar: 'OPENROUTER_API_KEY',
    models: [
      { id: 'google/gemini-2.5-flash', label: 'google/gemini-2.5-flash (Fastest)' },
      { id: 'anthropic/claude-sonnet-4.5', label: 'anthropic/claude-sonnet-4.5 (Strong)' },
      { id: 'openai/gpt-4o-mini', label: 'openai/gpt-4o-mini (Low cost)' },
      { id: 'openai/gpt-4.1-mini', label: 'openai/gpt-4.1-mini (Fast)' },
      { id: 'deepseek/deepseek-chat-v3-0324', label: 'deepseek/deepseek-chat-v3-0324 (Value)' },
    ],
  },
  local: {
    label: 'Local URL (Ollama / LM Studio / vLLM)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    requiresKey: false,
    envVar: 'LOCAL_API_KEY',
    models: [],
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    requiresKey: true,
    envVar: 'ANTHROPIC_API_KEY',
    models: [
      { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5 (Fastest)' },
      { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5 (Recommended)' },
      { id: 'claude-opus-4-1', label: 'claude-opus-4-1 (Highest quality)' },
    ],
  },
  gemini: {
    label: 'Google Gemini API',
    baseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true,
    envVar: 'GEMINI_API_KEY',
    models: [
      { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash (Fastest)' },
      { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro (Highest quality)' },
      { id: 'gemini-2.0-flash', label: 'gemini-2.0-flash (Legacy fast)' },
    ],
  },
};

function isLocalBaseUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]|host\.docker\.internal|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^/]+\.local)(:\d+)?(\/|$)/i.test(
    String(url || '').trim(),
  );
}

function normalizeBaseUrl(value, provider) {
  let url;
  try { url = new URL(value); } catch { /* Use the error below. */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('Enter an HTTP or HTTPS model server URL without credentials, a query, or a fragment.');
  }
  if (url.protocol === 'http:' && provider !== 'local' && !isLocalBaseUrl(url.origin)) {
    throw new Error('Hosted API endpoints require HTTPS.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || (provider === 'local' ? '/v1' : '/');
  return url.href.replace(/\/$/, '');
}

function isPrivateModelHost(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '0.0.0.0') return true;
  if (/^\[f[cd][0-9a-f]{2}:/i.test(hostname)) return true;
  if (!isIPv4(hostname)) return false;
  const [first, second] = hostname.split('.').map(Number);
  return first === 127 || first === 10 ||
    (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function normalizeProvider(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (!val || val === 'openai') return 'openai';
  if (val === 'openrouter' || val === 'open-router') return 'openrouter';
  if (val === 'local' || val === 'ollama' || val === 'lmstudio' || val === 'vllm') return 'local';
  if (val === 'anthropic' || val === 'claude') return 'anthropic';
  if (val === 'gemini' || val === 'google') return 'gemini';
  throw new Error('Choose a supported API provider.');
}

async function readModelReply(response) {
  try {
    return await response.json();
  } catch (error) {
    // V8 includes response text in JSON parse errors. Run errors are saved
    // and can be read by an integration client with only polling access.
    if (error instanceof SyntaxError) throw new Error('The model server returned invalid JSON.');
    throw error;
  }
}

export class DirectApiAdapter {
  constructor({ env = process.env, apiDefaults = {} } = {}) {
    this.id = 'api';
    this.label = 'Direct API / Local URL';
    this.description =
      'Calls OpenAI, OpenRouter, a local OpenAI-compatible server (Ollama/LM Studio/vLLM), Anthropic, or Gemini directly.';
    this.env = env;
    this.apiDefaults = apiDefaults;
    this.sessions = new Map();
  }

  #getEnvKeysPresent() {
    return {
      openai: Boolean(this.env.OPENAI_API_KEY),
      openrouter: Boolean(this.env.OPENROUTER_API_KEY),
      local: Boolean(this.env.LOCAL_API_KEY),
      anthropic: Boolean(this.env.ANTHROPIC_API_KEY),
      gemini: Boolean(this.env.GEMINI_API_KEY || this.env.GOOGLE_API_KEY),
    };
  }

  #resolveConfig({ model = '', apiConfig = {} } = {}) {
    const provider = normalizeProvider(apiConfig.provider || this.apiDefaults.provider || this.env.API_PROVIDER || 'openai');
    const defaults = API_PROVIDER_DEFAULTS[provider];

    const envKey =
      provider === 'openrouter'
        ? this.env.OPENROUTER_API_KEY
        : provider === 'local'
          ? this.env.LOCAL_API_KEY
          : provider === 'anthropic'
            ? this.env.ANTHROPIC_API_KEY
            : provider === 'gemini'
              ? this.env.GEMINI_API_KEY || this.env.GOOGLE_API_KEY
              : this.env.OPENAI_API_KEY;

    const configuredProvider = normalizeProvider(this.apiDefaults.provider || this.env.API_PROVIDER || 'openai');
    const configuredEndpoint = (provider === 'local' && this.env.LOCAL_API_BASE_URL) ||
      (provider === configuredProvider && (this.apiDefaults.baseUrl || this.env.API_BASE_URL)) || defaults.baseUrl;
    const expectedUrl = normalizeBaseUrl(configuredEndpoint, provider);
    const baseUrl = apiConfig.baseUrl ? normalizeBaseUrl(apiConfig.baseUrl, provider) : expectedUrl;
    const sameDestination = new URL(baseUrl).origin === new URL(expectedUrl).origin;
    if (apiConfig.apiKey && !apiConfig.baseUrl && new URL(expectedUrl).origin !== new URL(defaults.baseUrl).origin) {
      throw Object.assign(new Error('Enter the custom endpoint URL before using your own API key with it.'), { code: 'API_DESTINATION_CHANGED' });
    }
    const apiKey = String(apiConfig.apiKey || (sameDestination ? envKey : '') || '').trim();
    const resolvedModel =
      String(model && model !== 'cli-default' ? model : apiConfig.model || this.env.API_MODEL || defaults.defaultModel || '').trim();

    return { provider, apiKey, baseUrl, model: resolvedModel };
  }

  async checkStatus() {
    const envKeys = this.#getEnvKeysPresent();
    const anyEnvKey = envKeys.openai || envKeys.openrouter || envKeys.anthropic || envKeys.gemini;
    const allModels = [
      ...API_PROVIDER_DEFAULTS.openai.models,
      ...API_PROVIDER_DEFAULTS.openrouter.models,
      ...API_PROVIDER_DEFAULTS.anthropic.models,
      ...API_PROVIDER_DEFAULTS.gemini.models,
    ];
    const providers = Object.fromEntries(Object.entries(API_PROVIDER_DEFAULTS).map(([provider, defaults]) => {
      let configuredEndpointOrigin;
      try {
        const config = this.#resolveConfig({ apiConfig: { provider } });
        const origin = new URL(config.baseUrl).origin;
        if (origin !== new URL(defaults.baseUrl).origin) configuredEndpointOrigin = origin;
      } catch { /* An invalid configured endpoint is handled when the user tests it. */ }
      return [provider, configuredEndpointOrigin ? { ...defaults, configuredEndpointOrigin } : defaults];
    }));

    return {
      id: this.id,
      label: this.label,
      description: this.description,
      installed: true,
      authenticated: anyEnvKey,
      requiresApiKey: true,
      envKeys,
      providers,
      models: allModels,
      message: anyEnvKey
        ? 'Ready (API key detected in environment; can also override or choose Local URL in Settings)'
        : 'Enter an API key in Settings (OpenAI / OpenRouter / Anthropic / Gemini) or choose Local URL (Ollama / LM Studio / vLLM).',
    };
  }

  // A headless request uses the Companion's configured provider, never the
  // extension's settings or an unrelated provider's environment credential.
  async checkHeadlessAvailability({ model = '', inferencePolicy } = {}) {
    try {
      if (inferencePolicy === 'local-only') {
        const origin = this.#verifiedOrigin({ provider: 'local' });
        return Boolean(await verifyOllamaModel(origin, model, AbortSignal.timeout(4000)));
      }
      if (inferencePolicy !== 'any') return false;
      const cfg = this.#resolveConfig({ model });
      if (cfg.provider !== 'local') return Boolean(cfg.apiKey);
      const models = await this.#listLocalModels(cfg);
      return cfg.model ? models.some(({ id }) => id === cfg.model) : models.length === 1;
    } catch {
      // A failed probe is unavailable. Never expose endpoint errors to callers.
      return false;
    }
  }

  async checkOnDeviceAvailability({ warmCandidate = false } = {}) {
    const ollamaOrigin = configuredOllamaOrigin(this.env);
    const onDeviceVerified = Boolean(ollamaOrigin && await checkOllamaCloudDisabled(ollamaOrigin));
    const routing = { onDeviceVerified, ...(ollamaOrigin ? { ollamaOrigin } : {}) };
    if (!warmCandidate || !onDeviceVerified) return routing;
    const signal = AbortSignal.timeout(6_000);
    try {
      const model = await findWarmOllamaModel(ollamaOrigin, signal);
      if (!model) return routing;
      const result = await this.#callOllama({
        ollamaOrigin, model, schema: LOCAL_CHECK_SCHEMA, signal,
        messages: [{ role: 'user', content: 'Return exactly {"ok":true} for this synthetic connection test.' }],
        options: { num_predict: 40, temperature: 0 },
      });
      const data = JSON.parse(result.rawText);
      if (data?.ok === true && Object.keys(data).length === 1) return { ...routing, warmModel: model };
    } catch { /* First-run selection remains unchanged after unavailable or unsuitable inference. */ }
    return routing;
  }

  async discoverLocalModels({ baseUrl, apiKey, inferencePolicy, signal } = {}) {
    assertInferencePolicy('api', inferencePolicy);
    if (inferencePolicy === 'local-only') {
      const origin = this.#verifiedOrigin({ provider: 'local', baseUrl, apiKey });
      const models = await listVerifiedOllamaModels(origin, signal);
      return models.map(({ name }) => ({ id: name, label: name }));
    }
    const cfg = this.#resolveConfig({ apiConfig: { provider: 'local', baseUrl: baseUrl?.trim(), apiKey } });
    return this.#listLocalModels({ ...cfg, signal });
  }

  #verifiedOrigin(apiConfig) {
    const origin = configuredOllamaOrigin(this.env);
    const requested = apiConfig.baseUrl ? new URL(normalizeBaseUrl(apiConfig.baseUrl, 'local')) : null;
    if (!origin || apiConfig.provider !== 'local' ||
        (requested && (requested.origin !== origin || !['/', '/v1', '/v1/chat/completions'].includes(requested.pathname)))) {
      throw Object.assign(new Error('Select the verified local Ollama endpoint in Settings.'), { code: 'LOCAL_INFERENCE_UNVERIFIED' });
    }
    return origin;
  }

  async #listLocalModels({ baseUrl, apiKey, signal }) {
    if (!isPrivateModelHost(new URL(baseUrl).hostname)) {
      throw new Error('Model discovery requires localhost or a private IP address.');
    }
    const endpoint = `${baseUrl.replace(/\/chat\/completions$/i, '')}/models`;
    const headers = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const timeout = AbortSignal.timeout(4000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let models;
    try {
      const response = await fetch(endpoint, { headers, redirect: 'error', signal: requestSignal });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401 || response.status === 403) {
          throw new Error('The model server rejected the API key. Check the key in settings.');
        }
        throw new Error(`The model server could not list models (HTTP ${response.status}). Check the URL and port.`);
      }
      models = await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) throw new Error('The model server took too long to respond. Check the URL and port.');
      if (error instanceof SyntaxError) throw new Error('The model server returned an invalid model list.');
      if (error instanceof TypeError) throw new Error('Could not reach the model server. Check that it is running and confirm the URL and port.');
      throw error;
    }
    if (!Array.isArray(models?.data)) throw new Error('The model server returned an invalid model list.');
    const ids = new Set(models.data.flatMap((model) => (
      typeof model?.id === 'string' && model.id.trim() ? [model.id.trim()] : []
    )));
    return Array.from(ids, (id) => ({ id, label: id }));
  }

  #getSessionKey(sessionKey, cfg) {
    if (!sessionKey) return '';
    const credentialScope = cfg.apiKey ? createHash('sha256').update(cfg.apiKey).digest('hex') : '';
    return [sessionKey, cfg.provider, cfg.baseUrl, cfg.model, cfg.ollamaOrigin || '', credentialScope].join('::');
  }

  isSessionSeeded(sessionKey, { model = '', apiConfig = {} } = {}) {
    if (!sessionKey) return false;
    if (apiConfig.inferencePolicy === 'local-only') return false;
    const cfg = this.#resolveConfig({ model, apiConfig });
    const fullKey = this.#getSessionKey(sessionKey, cfg);
    const entry = this.sessions.get(fullKey);
    if (!entry) return false;
    if (Date.now() - entry.lastUsedAt > SESSION_IDLE_TTL_MS || entry.turnCount >= MAX_TURNS_PER_SESSION) {
      this.sessions.delete(fullKey);
      return false;
    }
    return entry.messages.length > 0;
  }

  async #callOpenAi({ provider, baseUrl, apiKey, model, effort, messages, signal, redirect, shortTurn }) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://github.com/GearlessJoeL/paint-it-black';
      headers['X-Title'] = 'Paint It Black';
    }

    const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
    const body = {
      model,
      messages,
      response_format: { type: 'json_object' },
    };
    if (effort && /^(o[134]|gpt-5)/i.test(model)) {
      body.reasoning_effort = effort === 'xhigh' ? 'high' : effort;
    }

    const local = provider === 'local' && isPrivateModelHost(new URL(endpoint).hostname);
    const post = local ? postLocalInference : fetch;
    const send = () => post(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
      redirect,
    });
    let res = await send();

    // Only retry a rejected response format, never a timeout or an auth error.
    if (res.status === 400) {
      const errText = await res.text().catch(() => '');
      if (!/response_format/i.test(errText)) {
        throw new Error('The API rejected the inference request (HTTP 400).');
      }
      const completion = local && shortTurn && baseUrl.endsWith('/v1') && qwenCompletion(model, messages);
      if (completion) {
        res = await postLocalInference(baseUrl + '/completions', { headers, body: JSON.stringify(completion), signal });
        if (res.ok) {
          const json = await readModelReply(res);
          return { rawText: json.choices?.[0]?.text || '', usage: json.usage || null };
        }
      }
      if (!completion || [400, 404, 405, 501].includes(res.status)) {
        delete body.response_format;
        res = await send();
      }
    }

    if (res.status === 401 || res.status === 403) {
      const err = new Error(`API authentication failed (HTTP ${res.status}). Check your API key in Settings.`);
      err.code = 'AUTH_REQUIRED';
      throw err;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`API error (HTTP ${res.status}).`);
    }

    const json = await readModelReply(res);
    const content = json.choices?.[0]?.message?.content;
    const rawText = Array.isArray(content)
      ? content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('')
      : String(content || '');

    return { rawText, usage: json.usage || null };
  }

  async #callAnthropic({ baseUrl, apiKey, model, messages, signal, redirect }) {
    const endpoint = /\/v1\/messages$/i.test(baseUrl) ? baseUrl : `${baseUrl}/v1/messages`;
    const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
    const chatMessages = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        ...(systemMsg ? { system: systemMsg } : {}),
        messages: chatMessages,
      }),
      signal,
      redirect,
    });

    if (res.status === 401 || res.status === 403) {
      const err = new Error(`Anthropic API authentication failed (HTTP ${res.status}). Check your API key in Settings.`);
      err.code = 'AUTH_REQUIRED';
      throw err;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Anthropic API error (HTTP ${res.status}).`);
    }

    const json = await res.json();
    const rawText = (Array.isArray(json.content) ? json.content : [])
      .filter((b) => b?.type === 'text')
      .map((b) => b.text)
      .join('');

    return { rawText, usage: json.usage || null };
  }

  async #callGemini({ baseUrl, apiKey, model, messages, signal, redirect }) {
    const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    const cleanModel = model.replace(/^models\//, '');
    const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        ...(systemMsg ? { systemInstruction: { parts: [{ text: systemMsg }] } } : {}),
        contents,
        generationConfig: {
          responseMimeType: 'application/json',
        },
      }),
      signal,
      redirect,
    });

    if (res.status === 401 || res.status === 403) {
      const err = new Error(`Gemini API authentication failed (HTTP ${res.status}). Check your API key in Settings.`);
      err.code = 'AUTH_REQUIRED';
      throw err;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Gemini API error (HTTP ${res.status}).`);
    }

    const json = await res.json();
    const parts = json.candidates?.[0]?.content?.parts || [];
    const rawText = parts.map((p) => p?.text || '').join('');
    return { rawText, usage: json.usageMetadata || null };
  }

  async #callOllama({ ollamaOrigin, model, messages, schema, signal, options }) {
    const res = await postLocalInference(`${ollamaOrigin}/api/chat`, {
      headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ model, messages, format: schema || 'json', stream: false, options }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Local Ollama could not generate JSON (HTTP ${res.status}).`);
    }
    const data = await readModelReply(res);
    if (data?.remote_host || data?.remote_model) {
      throw Object.assign(new Error('Ollama reported remote inference. Check its cloud settings.'), { code: 'LOCAL_INFERENCE_UNVERIFIED' });
    }
    return { rawText: data?.message?.content, usage: { inputTokens: data?.prompt_eval_count, outputTokens: data?.eval_count } };
  }

  async runUnifiedTurn({
    sessionKey = '',
    prompt,
    schema,
    model = '',
    effort = '',
    apiConfig = {},
    signal,
    onEvent = () => {},
    connectionTest = false,
  }) {
    assertInferencePolicy('api', apiConfig.inferencePolicy);
    const ollamaOrigin = apiConfig.inferencePolicy === 'local-only' ? this.#verifiedOrigin(apiConfig) : null;
    const cfg = ollamaOrigin
      ? { provider: 'local', apiKey: '', baseUrl: ollamaOrigin, ollamaOrigin, model: await verifyOllamaModel(ollamaOrigin, model, signal) }
      : this.#resolveConfig({ model, apiConfig });
    if (cfg.provider === 'local' && !cfg.model) {
      let models;
      try {
        models = await this.#listLocalModels({ ...cfg, signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(`${error.message} Enter a model ID in settings to use this endpoint.`);
      }
      if (models.length !== 1) {
        throw new Error(models.length
          ? 'Choose a model in settings. The model server offers multiple models.'
          : 'The model server reported no models. Load a model or enter its ID in settings.');
      }
      cfg.model = models[0].id;
    }

    const requiresKey = API_PROVIDER_DEFAULTS[cfg.provider]?.requiresKey !== false;
    if (requiresKey && !cfg.apiKey && !isLocalBaseUrl(cfg.baseUrl)) {
      const envHint = API_PROVIDER_DEFAULTS[cfg.provider]?.envVar || 'OPENAI_API_KEY';
      const err = new Error(
        `No API key configured for ${API_PROVIDER_DEFAULTS[cfg.provider].label}. Add one in Settings or set ${envHint} on the server.`,
      );
      err.code = 'AUTH_REQUIRED';
      throw err;
    }

    const fullKey = this.#getSessionKey(ollamaOrigin ? '' : sessionKey, cfg);
    let session = fullKey ? this.sessions.get(fullKey) : null;
    if (session && (Date.now() - session.lastUsedAt > SESSION_IDLE_TTL_MS || session.turnCount >= MAX_TURNS_PER_SESSION)) {
      this.sessions.delete(fullKey);
      session = null;
    }

    const conciseGeneration = cfg.provider === 'local' && schema?.properties?.operations &&
      schema.properties.jobIdentityEvidence && !schema.properties.intent;
    const systemPrompt = connectionTest
      ? 'Return a single JSON object that matches this schema:\n' + JSON.stringify(schema)
      : 'You are a precise LaTeX resume tailoring assistant. ' +
        (conciseGeneration ? 'Keep the edit plan short. Skip unchanged bullets. When existing wording already fits, prefer one reorder_bullets operation moving the strongest evidence first. Use the list target ID, all its bullet IDs in the new order, facts: [] and derivedMetric: null. ' : '') +
        'Always return ONLY a single valid raw JSON object matching this exact JSON Schema (no markdown fences, no extra prose):\n' + JSON.stringify(schema);

    const turnMessages = session
      ? [...session.messages, { role: 'user', content: String(prompt || '') }]
      : [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: String(prompt || '') },
        ];

    onEvent({ kind: 'status', text: `Calling ${API_PROVIDER_DEFAULTS[cfg.provider].label} (${cfg.model})…` });

    const request = { ...cfg, messages: turnMessages, schema, signal, redirect: 'error' };
    let result;
    if (ollamaOrigin) {
      result = await this.#callOllama(request);
    } else if (cfg.provider === 'anthropic') {
      result = await this.#callAnthropic(request);
    } else if (cfg.provider === 'gemini') {
      result = await this.#callGemini(request);
    } else {
      result = await this.#callOpenAi({ ...request, effort, shortTurn: connectionTest || conciseGeneration });
    }

    const data = extractJsonObject(result.rawText);
    if (!data) {
      throw new Error('The selected model did not return valid JSON. Retry or select another model.');
    }

    if (fullKey) {
      this.sessions.set(fullKey, {
        messages: [...turnMessages, { role: 'assistant', content: JSON.stringify(data) }],
        turnCount: (session?.turnCount || 0) + 1,
        lastUsedAt: Date.now(),
      });
      while (this.sessions.size > MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest) this.sessions.delete(oldest);
        else break;
      }
    }

    onEvent({ kind: 'status', text: `${API_PROVIDER_DEFAULTS[cfg.provider].label} finished` });
    return {
      provider: cfg.provider,
      data,
      rawText: result.rawText,
      conversationId: fullKey ? createHash('sha256').update(fullKey).digest('hex') : null,
      usage: result.usage,
    };
  }

  async runStructuredPrompt({
    prompt, schema, model = '', effort = '', apiConfig = {}, signal, onEvent = () => {}, connectionTest = false,
  }) {
    return this.runUnifiedTurn({ sessionKey: '', prompt, schema, model, effort, apiConfig, signal, onEvent, connectionTest });
  }

  dispose() {
    this.sessions.clear();
  }
}

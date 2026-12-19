import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { privateAntigravityArgs } from './private-resume.mjs';

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\r/g;
const AUTH_ERROR_RE =
  /please sign in|authentication required|oauth-callback|launch the cli without arguments to sign in/i;

const STATUS_CACHE_TTL_MS = 10 * 60_000;
const MODELS_PROBE_TIMEOUT_MS = 15_000;
const WORKER_IDLE_TTL_MS = 10 * 60_000;
const MAX_CACHED_WORKERS = 4;
const MAX_WORKER_TURNS = 12;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

/**
 * Extract a JSON object from raw LLM text (supports raw JSON, fenced ```json blocks, or balanced braces).
 */
export function extractJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  const text = String(raw || '').trim();
  if (!text) return null;

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // continue
  }

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    try {
      const parsed = JSON.parse(fenceMatch[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // continue
    }
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // continue
    }
  }

  return null;
}

/**
 * Parse `agy models` output into selectable model options.
 */
export function parseModelsOutput(raw) {
  const cleaned = stripAnsi(raw);
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const models = [];
  const seen = new Set();

  for (const line of lines) {
    if (
      /^[-=+─━│┌┐└┘├┤┬┴┼\s]+$/.test(line) ||
      /^(available models|model|name|id|status|provider)\b/i.test(line) ||
      AUTH_ERROR_RE.test(line)
    ) {
      continue;
    }

    const cleanedLine = line.replace(/^[*•▸▶✓\-\s]+/, '');
    const tokenMatch = cleanedLine.match(/^([a-z0-9][a-z0-9._:/-]{2,})(?:\s+(.*))?$/i);
    if (tokenMatch) {
      const id = tokenMatch[1];
      if (!seen.has(id) && /[a-z]/i.test(id) && !/^https?:/i.test(id)) {
        seen.add(id);
        const extra = tokenMatch[2]?.replace(/\s{2,}/g, ' · ').trim();
        models.push({
          id,
          label: extra ? `${id} (${extra})` : id,
        });
      }
    }
  }

  return models;
}

const EFFORT_TIER_ORDER = ['low', 'medium', 'high', 'xhigh'];
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/i;

function extractCleanBaseLabel(baseId, rawLabel) {
  const parenMatch = String(rawLabel || '').match(/^[^(]+\((.+)\)$/);
  const inner = parenMatch ? parenMatch[1].trim() : baseId;
  const stripped = inner.replace(/\s*\((low|medium|high|xhigh)\)\s*$/i, '').trim();
  return stripped || baseId;
}

/**
 * Collapse effort-suffixed Antigravity model IDs (e.g. `gemini-4-neon-low/medium/high/xhigh`)
 * into unique base models with a separate `efforts` list + `variants` map so the UI can pick
 * Model and Reasoning Effort independently.
 */
export function groupModelsByEffort(rawModels = []) {
  const groups = new Map();

  for (const item of rawModels) {
    const id = String(item?.id || '').trim();
    if (!id) continue;
    const match = id.match(EFFORT_SUFFIX_RE);
    const baseId = match ? match[1] : id;
    const tier = match ? match[2].toLowerCase() : null;

    if (!groups.has(baseId)) {
      groups.set(baseId, {
        id: baseId,
        label: extractCleanBaseLabel(baseId, item.label),
        efforts: [],
        variants: {},
      });
    }
    const group = groups.get(baseId);
    if (tier) {
      group.variants[tier] = id;
      if (!group.efforts.includes(tier)) {
        group.efforts.push(tier);
      }
    }
  }

  for (const group of groups.values()) {
    group.efforts.sort((a, b) => EFFORT_TIER_ORDER.indexOf(a) - EFFORT_TIER_ORDER.indexOf(b));
  }

  return [...groups.values()];
}

/**
 * Shared NDJSON line processor for both one-shot `agy --print` and persistent `stream-json` workers.
 */
function handleAgyStreamLine(line, streamName, state, { onEvent, onAuthError }) {
  const cleaned = stripAnsi(line).trim();
  if (!cleaned) return;

  if (AUTH_ERROR_RE.test(cleaned)) {
    const err = new Error(
      'Antigravity CLI is not signed in yet. Open your terminal (or WSL), run `agy`, sign in with your Google AI Pro account, and try again.',
    );
    err.code = 'AUTH_REQUIRED';
    onAuthError(err);
    return;
  }

  if (streamName === 'stderr') {
    onEvent?.({ kind: 'stderr', text: cleaned });
    return;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    onEvent?.({ kind: 'stdout', text: cleaned });
    return;
  }

  if (!parsed || typeof parsed !== 'object') return;

  const eventName = String(parsed.event || parsed.type || '').toLowerCase();

  if (eventName === 'init') {
    if (parsed.conversation_id) state.conversationId = parsed.conversation_id;
    state.initialized = true;
    state.onInit?.(parsed);
    const modelName = parsed.init?.model;
    if (modelName) {
      onEvent?.({ kind: 'status', text: `Antigravity session started (${modelName})` });
    }
    return;
  }

  if (eventName === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
    const step = parsed.step_update;
    if (step.conversation_id) state.conversationId = step.conversation_id;
    if (step.usage) state.usage = step.usage;

    const stepType = String(step.step_type || '').toLowerCase();
    const thoughtDelta = step.thought_delta || step.thinking_delta || step.thought || '';
    if (thoughtDelta) {
      onEvent?.({ kind: 'thought', text: String(thoughtDelta) });
    }

    if (stepType === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
      state.accumulatedText += step.text_delta;
      onEvent?.({ kind: 'delta', text: step.text_delta });
    } else if (stepType && !['user_input', 'unknown', 'agent_response', 'finish', 'system_message'].includes(stepType)) {
      if (step.state === 'ACTIVE' || step.state === 'DONE') {
        onEvent?.({ kind: 'status', text: `Step ${step.step_index ?? ''}: ${stepType} (${step.state})` });
      }
    }
    return;
  }

  if (eventName === 'result' && parsed.result && typeof parsed.result === 'object') {
    const resObj = parsed.result;
    state.finalEnvelope = resObj;
    if (resObj.conversation_id) state.conversationId = resObj.conversation_id;
    if (resObj.usage) state.usage = resObj.usage;
    if (resObj.structured_output !== undefined || resObj.structuredOutput !== undefined) {
      const candidate = resObj.structured_output ?? resObj.structuredOutput;
      state.structuredOutput = extractJsonObject(candidate) || candidate;
    }
    if (typeof resObj.response === 'string' && resObj.response.trim()) {
      state.accumulatedText = resObj.response;
    }
    const durationLabel =
      typeof resObj.duration_seconds === 'number' ? ` in ${resObj.duration_seconds.toFixed(1)}s` : '';
    onEvent?.({
      kind: 'status',
      text: `Antigravity finished (${resObj.status || 'done'}${durationLabel})`,
    });
    state.onTurnResult?.(resObj);
    return;
  }

  // Fallback for generic/older CLI envelopes
  if (parsed.conversation_id || parsed.conversationId) {
    state.conversationId = parsed.conversation_id || parsed.conversationId;
  }
  if (parsed.usage) state.usage = parsed.usage;
  if (parsed.structured_output !== undefined || parsed.structuredOutput !== undefined) {
    const candidate = parsed.structured_output ?? parsed.structuredOutput;
    state.structuredOutput = extractJsonObject(candidate) || candidate;
  }

  if (parsed.error) {
    const msg = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || JSON.stringify(parsed.error);
    if (AUTH_ERROR_RE.test(msg)) {
      const err = new Error(
        'Antigravity CLI is not signed in yet. Run `agy` in your terminal (or WSL) to sign in with your Google AI Pro account.',
      );
      err.code = 'AUTH_REQUIRED';
      onAuthError(err);
      return;
    }
    onEvent?.({ kind: 'warning', text: msg });
  }

  if (eventName.includes('thought') || eventName.includes('thinking') || parsed.thought) {
    const thoughtText = parsed.thought || parsed.delta || parsed.text || '';
    if (thoughtText) onEvent?.({ kind: 'thought', text: String(thoughtText) });
    return;
  }

  if (eventName.includes('tool') || parsed.tool_call || parsed.toolCall) {
    const toolName = parsed.tool_name || parsed.name || parsed.tool_call?.name || parsed.toolCall?.name || 'tool';
    onEvent?.({ kind: 'status', text: `Agent invoked ${toolName}` });
    return;
  }

  if (parsed.status || eventName === 'final' || eventName === 'done') {
    state.finalEnvelope = parsed;
    if (typeof parsed.response === 'string' && parsed.response.trim()) {
      state.accumulatedText = parsed.response;
    }
    onEvent?.({ kind: 'status', text: `Antigravity finished (${parsed.status || 'done'})` });
    state.onTurnResult?.(parsed);
    return;
  }

  const deltaText =
    typeof parsed.text_delta === 'string'
      ? parsed.text_delta
      : typeof parsed.delta === 'string'
        ? parsed.delta
        : typeof parsed.text === 'string'
          ? parsed.text
          : typeof parsed.content === 'string'
            ? parsed.content
            : typeof parsed.message?.content === 'string'
              ? parsed.message.content
              : '';

  if (deltaText) {
    state.accumulatedText += deltaText;
    onEvent?.({ kind: 'delta', text: deltaText });
  }
}

function resolveStructuredFromState(state) {
  return (
    state.structuredOutput ||
    extractJsonObject(state.finalEnvelope?.structured_output) ||
    extractJsonObject(state.finalEnvelope?.structuredOutput) ||
    extractJsonObject(state.finalEnvelope?.response) ||
    (typeof state.finalEnvelope?.result === 'string' ? extractJsonObject(state.finalEnvelope.result) : null) ||
    extractJsonObject(state.accumulatedText)
  );
}

/**
 * Persistent bidirectional `agy --input-format stream-json --output-format stream-json` process.
 * Pre-initializes at spawn (0 AI tokens) and preserves warm KV cache across turns.
 */
export class PersistentAgyWorker {
  constructor({ binaryPath, env, schemaPath, model = '', effort = '', cwd = os.tmpdir(), onAuthInvalidate }) {
    this.binaryPath = binaryPath;
    this.env = env;
    this.schemaPath = schemaPath;
    this.model = model;
    this.effort = effort;
    this.cwd = cwd;
    this.onAuthInvalidate = onAuthInvalidate;

    this.alive = true;
    this.busy = false;
    this.seeded = false;
    this.turnCount = 0;
    this.lastUsedAt = Date.now();
    this.idleTimer = null;

    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.stderrLog = '';
    this.lastResultError = '';
    this.activeTurn = null;

    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--print-timeout',
      '300s',
      '--json-schema',
      schemaPath,
    ];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push('--print=');

    const spawnOpts = {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath)) {
      spawnOpts.shell = true;
    }

    this.child = spawn(binaryPath, args, spawnOpts);

    let initResolved = false;
    let resolveInit;
    let rejectInit;
    this.initPromise = new Promise((res, rej) => {
      resolveInit = res;
      rejectInit = rej;
    });
    // Prevent unhandled rejection if pre-warmed spare fails before anyone awaits it
    this.initPromise.catch(() => {});

    this.streamState = {
      initialized: false,
      conversationId: null,
      accumulatedText: '',
      finalEnvelope: null,
      structuredOutput: null,
      usage: null,
      onInit: () => {
        if (!initResolved) {
          initResolved = true;
          resolveInit();
        }
      },
      onTurnResult: (resObj) => {
        if (!this.activeTurn && resObj?.status === 'ERROR') {
          this.lastResultError = String(resObj.error || resObj.response || '').trim();
          failAll(new Error(this.lastResultError || 'Antigravity worker failed during initialization.'));
          return;
        }
        this.#finishTurnFromResult(resObj);
      },
    };

    const failAll = (err) => {
      this.alive = false;
      clearTimeout(this.idleTimer);
      if (!initResolved) {
        initResolved = true;
        rejectInit(err);
      }
      if (this.activeTurn) {
        const t = this.activeTurn;
        this.activeTurn = null;
        this.busy = false;
        t.signal?.removeEventListener('abort', t.onAbort);
        t.reject(err);
      }
    };

    this.child.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk.toString('utf8');
      const lines = this.stdoutBuf.split('\n');
      this.stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        handleAgyStreamLine(line, 'stdout', this.streamState, {
          onEvent: (ev) => this.activeTurn?.onEvent?.(ev),
          onAuthError: (err) => {
            this.onAuthInvalidate?.();
            failAll(err);
            this.dispose();
          },
        });
      }
    });

    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this.stderrLog = (this.stderrLog + text).slice(-1600);
      this.stderrBuf += text;
      const lines = this.stderrBuf.split('\n');
      this.stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        handleAgyStreamLine(line, 'stderr', this.streamState, {
          onEvent: (ev) => this.activeTurn?.onEvent?.(ev),
          onAuthError: (err) => {
            this.onAuthInvalidate?.();
            failAll(err);
            this.dispose();
          },
        });
      }
    });

    this.child.on('error', (err) => {
      failAll(new Error(`Failed to spawn agy (${binaryPath}): ${err.message}`));
    });

    this.child.on('close', (code) => {
      const detail = this.lastResultError || stripAnsi(this.stderrLog || this.stderrBuf).trim().slice(-600);
      failAll(
        new Error(
          detail ? `agy worker closed (code ${code}): ${detail}` : `agy worker closed unexpectedly (code ${code})`,
        ),
      );
    });

    this.#resetIdleTimer();
  }

  #resetIdleTimer() {
    clearTimeout(this.idleTimer);
    if (!this.alive) return;
    this.idleTimer = setTimeout(() => {
      if (!this.busy) this.dispose();
    }, WORKER_IDLE_TTL_MS);
    this.idleTimer.unref?.();
  }

  #finishTurnFromResult(resObj) {
    const turn = this.activeTurn;
    if (!turn) return;
    this.activeTurn = null;
    this.busy = false;
    this.turnCount += 1;
    this.lastUsedAt = Date.now();
    turn.signal?.removeEventListener('abort', turn.onAbort);
    this.#resetIdleTimer();

    if (resObj?.status === 'ERROR') {
      const msg = resObj.error || resObj.response || 'Antigravity returned an error status.';
      if (AUTH_ERROR_RE.test(msg)) {
        this.onAuthInvalidate?.();
        const err = new Error(msg);
        err.code = 'AUTH_REQUIRED';
        turn.reject(err);
        this.dispose();
        return;
      }
      turn.reject(new Error(msg));
      return;
    }

    const extracted = resolveStructuredFromState(this.streamState);
    if (!extracted) {
      const preview = stripAnsi(this.streamState.accumulatedText).trim().slice(0, 500);
      turn.reject(
        new Error(`Antigravity did not return valid structured JSON. Output preview: ${preview || '(empty)'}`),
      );
      return;
    }

    this.seeded = true;
    turn.resolve({
      data: extracted,
      rawText: this.streamState.accumulatedText,
      conversationId: this.streamState.conversationId,
      usage: this.streamState.usage,
    });
  }

  async runTurn(prompt, { signal, onEvent } = {}) {
    if (!this.alive) {
      throw new Error('agy worker is no longer alive');
    }
    if (this.busy) {
      throw new Error('agy worker is already busy');
    }

    await this.initPromise;
    if (!this.alive) {
      throw new Error('agy worker exited during init');
    }

    if (signal?.aborted) {
      const err = new Error('Generation cancelled by user');
      err.code = 'ABORTED';
      throw err;
    }

    this.busy = true;
    clearTimeout(this.idleTimer);

    // Reset per-turn collectors (preserve conversationId)
    this.streamState.accumulatedText = '';
    this.streamState.finalEnvelope = null;
    this.streamState.structuredOutput = null;
    this.streamState.usage = null;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.activeTurn?.reject !== reject) return;
        this.activeTurn = null;
        this.busy = false;
        const err = new Error('Generation cancelled by user');
        err.code = 'ABORTED';
        this.dispose();
        reject(err);
      };

      this.activeTurn = { resolve, reject, onEvent, signal, onAbort };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const payloadLine = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
      this.child.stdin.write(payloadLine, 'utf8', (writeErr) => {
        if (writeErr && this.activeTurn?.reject === reject) {
          this.activeTurn = null;
          this.busy = false;
          signal?.removeEventListener('abort', onAbort);
          this.dispose();
          reject(writeErr);
        }
      });
    });
  }

  dispose() {
    this.alive = false;
    clearTimeout(this.idleTimer);
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      this.child.kill('SIGTERM');
      const ref = this.child;
      setTimeout(() => {
        try {
          ref.kill('SIGKILL');
        } catch {
          // already exited
        }
      }, 1200).unref?.();
    } catch {
      // ignore
    }
  }
}

export class AntigravityCliAdapter {
  constructor({ binaryPath, env }) {
    this.id = 'antigravity';
    this.label = 'Antigravity CLI (agy)';
    this.description = 'Runs local Antigravity CLI using your signed-in Google AI Pro account.';
    this.binaryPath = binaryPath;
    this.env = env;

    this.statusCache = null;
    this.statusCachedAt = 0;
    this.statusInFlight = null;
    this.lastKnownModels = [];

    this.schemaDirPromise = null;
    this.schemaFiles = new Map();
    this.spareWorkers = new Map();
    this.sessionWorkers = new Map();
  }

  invalidateStatusCache() {
    this.statusCache = null;
    this.statusCachedAt = 0;
  }

  async checkStatus({ forceRefresh = false } = {}) {
    if (
      !forceRefresh &&
      this.statusCache &&
      this.statusCache.authenticated &&
      this.statusCache.models.length > 0 &&
      Date.now() - this.statusCachedAt < STATUS_CACHE_TTL_MS
    ) {
      return this.statusCache;
    }

    if (this.statusInFlight && !forceRefresh) {
      return this.statusInFlight;
    }

    this.statusInFlight = this.#probeModelsStatus().finally(() => {
      this.statusInFlight = null;
    });
    return this.statusInFlight;
  }

  async #probeModelsStatus() {
    try {
      await fs.access(this.binaryPath, fs.constants.X_OK);
    } catch {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        installed: false,
        authenticated: false,
        binaryPath: this.binaryPath,
        models: [],
        message: `Antigravity CLI not found at ${this.binaryPath}. Install agy or set AGY_BIN.`,
      };
    }

    return new Promise((resolve) => {
      const spawnOpts = {
        env: this.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.binaryPath)) {
        spawnOpts.shell = true;
      }
      const child = spawn(this.binaryPath, ['models'], spawnOpts);

      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result.models?.length > 0) {
          this.lastKnownModels = result.models;
        }
        if (result.authenticated && result.models?.length > 0) {
          this.statusCache = result;
          this.statusCachedAt = Date.now();
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1000).unref();
        finish({
          id: this.id,
          label: this.label,
          description: this.description,
          installed: true,
          authenticated: this.lastKnownModels.length > 0,
          binaryPath: this.binaryPath,
          models: this.lastKnownModels,
          message:
            this.lastKnownModels.length > 0
              ? `Ready (${this.lastKnownModels.length} cached models; refresh timed out)`
              : 'Timed out checking Antigravity CLI auth status. Run `agy` in terminal to verify sign-in.',
        });
      }, MODELS_PROBE_TIMEOUT_MS);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        finish({
          id: this.id,
          label: this.label,
          description: this.description,
          installed: false,
          authenticated: false,
          binaryPath: this.binaryPath,
          models: [],
          message: `Failed to execute agy: ${err.message}`,
        });
      });

      child.on('close', (code) => {
        const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
        if (AUTH_ERROR_RE.test(combined)) {
          finish({
            id: this.id,
            label: this.label,
            description: this.description,
            installed: true,
            authenticated: false,
            binaryPath: this.binaryPath,
            models: [],
            message:
              'Antigravity CLI needs a one-time sign-in. Open your terminal (or WSL on Windows), run `agy`, complete Google AI Pro sign-in, then click Retry.',
          });
          return;
        }

        const parsedRaw = parseModelsOutput(stdout);
        const grouped = groupModelsByEffort(parsedRaw);
        const models = grouped.length > 0 ? grouped : this.lastKnownModels;
        finish({
          id: this.id,
          label: this.label,
          description: this.description,
          installed: true,
          authenticated: code === 0,
          binaryPath: this.binaryPath,
          models,
          message:
            code === 0
              ? `Ready (${models.length || 'default'} model${models.length === 1 ? '' : 's'} available)`
              : combined || `agy models exited with code ${code}`,
        });
      });
    });
  }

  #pickVariantForEffort(group, desiredEffort) {
    const variants = group?.variants;
    if (!variants || Object.keys(variants).length === 0) return '';
    const norm = String(desiredEffort || 'low').toLowerCase();
    if (variants[norm]) return variants[norm];
    const fallbacks =
      norm === 'xhigh'
        ? ['high', 'medium', 'low']
        : norm === 'high'
          ? ['xhigh', 'medium', 'low']
          : norm === 'medium'
            ? ['low', 'high', 'xhigh']
            : ['medium', 'high', 'xhigh'];
    for (const tier of fallbacks) {
      if (variants[tier]) return variants[tier];
    }
    return Object.values(variants)[0] || '';
  }

  resolveModelAndEffort({ model = '', effort = '' } = {}) {
    const knownModels = this.statusCache?.models || this.lastKnownModels || [];
    const byId = new Map(knownModels.map((m) => [m.id, m]));
    const normEffort = String(effort || '').trim().toLowerCase();

    if (model === 'cli-default') {
      return { modelArg: '', effortArg: normEffort };
    }

    if (model) {
      // Exact match against grouped base model (e.g. `gemini-4-neon` + `effort: 'medium'`)
      const directGroup = byId.get(model);
      if (directGroup) {
        const variant = this.#pickVariantForEffort(directGroup, normEffort || 'low');
        if (variant) {
          return { modelArg: variant, effortArg: '' };
        }
        return { modelArg: directGroup.id, effortArg: '' };
      }

      // Legacy suffixed model ID (e.g. `gemini-4-hydrogen-high`): combine with requested effort if group exists
      const suffixMatch = String(model).match(EFFORT_SUFFIX_RE);
      if (suffixMatch) {
        const [, baseId, embeddedTier] = suffixMatch;
        const parentGroup = byId.get(baseId);
        if (parentGroup) {
          const variant = this.#pickVariantForEffort(parentGroup, normEffort || embeddedTier.toLowerCase());
          if (variant) return { modelArg: variant, effortArg: '' };
        }
        // Unknown or uncached suffixed model: pass as-is without `--effort` to avoid conflict
        return { modelArg: model, effortArg: '' };
      }

      return {
        modelArg: model,
        effortArg: normEffort || 'low',
      };
    }

    // Auto Fast default: prefer Gemini 3.8 Flash, then Gemini 4 Argon, paired with chosen effort (default low)
    for (const candidateBase of ['gemini-3.8-flash', 'gemini-4-argon']) {
      const group = byId.get(candidateBase);
      if (group) {
        const variant = this.#pickVariantForEffort(group, normEffort || 'low');
        if (variant) return { modelArg: variant, effortArg: '' };
      }
    }
    return {
      modelArg: '',
      effortArg: normEffort || 'low',
    };
  }

  reset() {
    this.dispose();
    this.invalidateStatusCache();
  }

  async #getSchemaPath(schema) {
    const raw = JSON.stringify(schema);
    const cached = this.schemaFiles.get(raw);
    if (cached) {
      try {
        await fs.access(cached);
        return cached;
      } catch {
        this.schemaFiles.delete(raw);
      }
    }

    if (!this.schemaDirPromise) {
      this.schemaDirPromise = fs.mkdtemp(path.join(os.tmpdir(), 'resume-tailor-schemas-'));
    }
    let dir = await this.schemaDirPromise;
    try {
      await fs.access(dir);
    } catch {
      this.schemaDirPromise = fs.mkdtemp(path.join(os.tmpdir(), 'resume-tailor-schemas-'));
      dir = await this.schemaDirPromise;
    }

    const filePath = path.join(dir, `schema-${this.schemaFiles.size + 1}.json`);
    await fs.writeFile(filePath, JSON.stringify(schema, null, 2), 'utf8');
    this.schemaFiles.set(raw, filePath);
    return filePath;
  }

  isSessionSeeded(sessionKey, { model = '', effort = '' } = {}) {
    if (!sessionKey) return false;
    const { modelArg, effortArg } = this.resolveModelAndEffort({ model, effort });
    const key = `${sessionKey}::${modelArg}::${effortArg}`;
    const worker = this.sessionWorkers.get(key);
    return Boolean(worker && worker.alive && !worker.busy && worker.seeded && worker.turnCount < MAX_WORKER_TURNS);
  }

  async #spawnSpareWorker({ schemaPath, modelArg, effortArg }) {
    const configKey = `${schemaPath}::${modelArg}::${effortArg}`;
    const existing = this.spareWorkers.get(configKey);
    if (existing && existing.alive && !existing.busy) {
      return existing;
    }

    const worker = new PersistentAgyWorker({
      binaryPath: this.binaryPath,
      env: this.env,
      schemaPath,
      model: modelArg,
      effort: effortArg,
      cwd: os.tmpdir(),
      onAuthInvalidate: () => this.invalidateStatusCache(),
    });
    this.spareWorkers.set(configKey, worker);
    return worker;
  }

  /**
   * Zero-token warmup: caches `agy models` and pre-initializes one background `stream-json`
   * process so Turn 1 skips CLI cold startup (~2.5s).
   */
  async prewarm({ schema, model = '', effort = '' } = {}) {
    try {
      const status = await this.checkStatus();
      if (!status?.installed || !status?.authenticated || !schema) return { ok: false };
      const schemaPath = await this.#getSchemaPath(schema);
      const { modelArg, effortArg } = this.resolveModelAndEffort({ model, effort });
      const spare = await this.#spawnSpareWorker({ schemaPath, modelArg, effortArg });
      await spare.initPromise.catch(() => {});
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  #evictExcessSessionWorkers() {
    while (this.sessionWorkers.size > MAX_CACHED_WORKERS) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, w] of this.sessionWorkers.entries()) {
        if (!w.busy && w.lastUsedAt < oldestTime) {
          oldestTime = w.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = this.sessionWorkers.get(oldestKey);
      this.sessionWorkers.delete(oldestKey);
      victim?.dispose();
    }
  }

  /**
   * Execute a turn on a pre-initialized / per-job persistent `stream-json` worker.
   * Reuses the same live `agy` process & KV cache across tailor -> repair -> chat turns.
   */
  async runUnifiedTurn({ sessionKey = '', prompt, schema, model = '', effort = '', signal, onEvent = () => {} }) {
    // Ensure model table is populated before resolving Auto-Fast model ID
    await this.checkStatus().catch(() => null);
    const schemaPath = await this.#getSchemaPath(schema);
    const { modelArg, effortArg } = this.resolveModelAndEffort({ model, effort });
    const configKey = `${schemaPath}::${modelArg}::${effortArg}`;
    const fullSessionKey = sessionKey ? `${sessionKey}::${modelArg}::${effortArg}` : '';

    let worker = fullSessionKey ? this.sessionWorkers.get(fullSessionKey) : null;
    if (worker && (!worker.alive || worker.busy || worker.turnCount >= MAX_WORKER_TURNS)) {
      if (!worker.busy) worker.dispose();
      this.sessionWorkers.delete(fullSessionKey);
      worker = null;
    }

    if (!worker) {
      const spare = this.spareWorkers.get(configKey);
      if (spare && spare.alive && !spare.busy) {
        this.spareWorkers.delete(configKey);
        worker = spare;
      } else {
        worker = new PersistentAgyWorker({
          binaryPath: this.binaryPath,
          env: this.env,
          schemaPath,
          model: modelArg,
          effort: effortArg,
          cwd: os.tmpdir(),
          onAuthInvalidate: () => this.invalidateStatusCache(),
        });
      }

      // Replenish pre-initialized zero-token spare in background for next request
      this.#spawnSpareWorker({ schemaPath, modelArg, effortArg }).catch(() => {});
    }

    try {
      const res = await worker.runTurn(prompt, { signal, onEvent });
      if (fullSessionKey && worker.alive) {
        this.sessionWorkers.set(fullSessionKey, worker);
        this.#evictExcessSessionWorkers();
      } else {
        worker.dispose();
      }
      return res;
    } catch (err) {
      if (fullSessionKey && this.sessionWorkers.get(fullSessionKey) === worker) {
        this.sessionWorkers.delete(fullSessionKey);
      }
      worker.dispose();
      throw err;
    }
  }

  /**
   * One-shot `agy --print` fallback (used by direct tests or explicit conversationId calls).
   */
  async runStructuredPrompt({
    prompt,
    schema,
    model = '',
    effort = '',
    cwd = os.tmpdir(),
    conversationId = '',
    signal,
    privateResume = false,
    connectionTest = false,
    onEvent = () => {},
  }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-tailor-agy-'));
    const schemaPath = path.join(tmpDir, 'schema.json');
    await fs.writeFile(schemaPath, JSON.stringify(schema, null, 2), 'utf8');

    try {
      if (connectionTest) {
        await this.checkStatus().catch(() => null);
        signal?.throwIfAborted();
      }
      const { modelArg, effortArg } = connectionTest || model || effort
        ? this.resolveModelAndEffort({ model, effort })
        : { modelArg: '', effortArg: '' };
      const args = [
        '--output-format', 'stream-json',
        '--disable-slash-commands',
        '--print-timeout', connectionTest ? '75s' : '300s',
        '--json-schema', schemaPath,
      ];
      const isolated = privateResume || connectionTest;
      if (isolated) {
        args.push(...await privateAntigravityArgs({
          binaryPath: this.binaryPath, env: this.env, cwd, signal,
        }));
      }
      signal?.throwIfAborted();
      if (modelArg) args.push('--model', modelArg);
      if (effortArg) args.push('--effort', effortArg);
      if (!isolated && conversationId) args.push('--conversation', conversationId);
      if (isolated) args.push('--input-format', 'stream-json', '--print=');
      else args.push(`--print=${prompt}`);
      return await this.#spawnAndCollect({ args, cwd, signal, onEvent, ...(isolated ? { stdinPrompt: prompt } : {}) });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  #spawnAndCollect({ args, cwd, signal, onEvent, stdinPrompt }) {
    return new Promise((resolve, reject) => {
      const spawnOpts = {
        cwd,
        env: this.env,
        stdio: [stdinPrompt === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      };
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.binaryPath)) {
        spawnOpts.shell = true;
      }
      const child = spawn(this.binaryPath, args, spawnOpts);

      let stdoutBuf = '';
      let stderrBuf = '';
      let rawStdout = '';
      let rawStderr = '';
      let settled = false;

      const streamState = {
        initialized: false,
        conversationId: null,
        accumulatedText: '',
        finalEnvelope: null,
        structuredOutput: null,
        usage: null,
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1500).unref();
        reject(err);
      };

      const onAbort = () => {
        const err = new Error('Generation cancelled by user');
        err.code = 'ABORTED';
        fail(err);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const handleLine = (line, streamName) => {
        handleAgyStreamLine(line, streamName, streamState, {
          onEvent: stdinPrompt === undefined ? onEvent : (event) => {
            if (event.kind === 'status') onEvent(event);
          },
          onAuthError: (err) => {
            this.invalidateStatusCache();
            fail(err);
          },
        });
      };

      child.stdout.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        rawStdout += str;
        stdoutBuf += str;
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) handleLine(line, 'stdout');
      });

      child.stderr.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        rawStderr += str;
        stderrBuf += str;
        const lines = stderrBuf.split('\n');
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) handleLine(line, 'stderr');
      });

      child.on('error', fail);

      if (stdinPrompt !== undefined) {
        child.stdin.on('error', (err) => { if (err.code !== 'EPIPE') fail(err); });
        const payload = JSON.stringify({ event: 'user', message: { content: stdinPrompt } }) + '\n';
        child.stdin.end(payload, 'utf8');
      }

      child.on('close', (code) => {
        if (settled) return;
        if (stdoutBuf.trim()) handleLine(stdoutBuf, 'stdout');
        if (stderrBuf.trim()) handleLine(stderrBuf, 'stderr');
        if (settled) return;

        settled = true;
        signal?.removeEventListener('abort', onAbort);

        const combined = stripAnsi(`${rawStdout}\n${rawStderr}`);
        if (AUTH_ERROR_RE.test(combined)) {
          this.invalidateStatusCache();
          const err = new Error(
            'Antigravity CLI is not signed in yet. Open your terminal (or WSL), run `agy`, sign in with your Google AI Pro account, and try again.',
          );
          err.code = 'AUTH_REQUIRED';
          reject(err);
          return;
        }

        const result = streamState.finalEnvelope;
        const reportedError = String(result?.status || '').toUpperCase() === 'ERROR';
        if (code !== 0 || reportedError) {
          const message = result?.error?.message || result?.error || (reportedError && result?.response);
          const detail = message
            ? stripAnsi(message).trim().slice(0, 1000)
            : stripAnsi(rawStderr || rawStdout).trim().slice(-1000);
          const context = reportedError ? 'Antigravity returned an error' : `agy exited with code ${code}`;
          reject(new Error(`${context}: ${detail || 'Unknown error'}`));
          return;
        }

        const extracted = resolveStructuredFromState(streamState);
        if (!extracted) {
          reject(Object.assign(new Error('Antigravity did not return valid structured JSON.'), { code: 'AGY_INVALID_RESPONSE' }));
          return;
        }

        resolve({
          data: extracted,
          rawText: streamState.accumulatedText || rawStdout,
          conversationId: streamState.conversationId,
          usage: streamState.usage,
        });
      });
    });
  }

  dispose() {
    for (const w of this.spareWorkers.values()) w.dispose();
    this.spareWorkers.clear();
    for (const w of this.sessionWorkers.values()) w.dispose();
    this.sessionWorkers.clear();
    this.schemaFiles.clear();
    if (this.schemaDirPromise) {
      this.schemaDirPromise
        .then((dir) => fs.rm(dir, { recursive: true, force: true }))
        .catch(() => {});
      this.schemaDirPromise = null;
    }
  }
}

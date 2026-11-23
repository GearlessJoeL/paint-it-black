import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { extractJsonObject } from './antigravity.mjs';
import { discoverCodexModels } from './codex-models.mjs';

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\r/g;
const AUTH_ERROR_RE =
  /not logged in|codex login|authentication required|invalid api key|unauthorized|missing api key|please sign in/i;
const STATUS_CACHE_TTL_MS = 120_000;
const execFileAsync = promisify(execFile);

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

/**
 * OpenAI / Codex strict structured outputs require `additionalProperties: false`
 * AND every property key listed in `required` on every object schema node.
 */
export function toStrictOpenAiSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }
  const clone = { ...schema };
  if (clone.type === 'object' && clone.properties && typeof clone.properties === 'object') {
    const nextProps = {};
    for (const [k, v] of Object.entries(clone.properties)) {
      nextProps[k] = toStrictOpenAiSchema(v);
    }
    clone.properties = nextProps;
    clone.additionalProperties = false;
    clone.required = Object.keys(nextProps);
  } else if (clone.type === 'array' && clone.items) {
    clone.items = toStrictOpenAiSchema(clone.items);
  }
  return clone;
}

export class CodexCliAdapter {
  constructor({ binaryPath, env, modelDiscoveryTimeoutMs = 10_000 }) {
    this.id = 'codex';
    this.label = 'Codex CLI (codex)';
    this.description = 'Runs local OpenAI Codex CLI (`codex exec`) using your ChatGPT/Codex login or OPENAI_API_KEY.';
    this.binaryPath = binaryPath;
    this.env = env;
    this.modelDiscoveryTimeoutMs = modelDiscoveryTimeoutMs;

    this.statusCache = null;
    this.statusCachedAt = 0;
    this.statusInFlight = null;
    this.statusGeneration = 0;
  }

  invalidateStatusCache() {
    this.statusCache = null;
    this.statusCachedAt = 0;
    this.statusGeneration += 1;
    this.statusInFlight = null;
  }

  async checkStatus({ forceRefresh = false } = {}) {
    if (
      !forceRefresh &&
      this.statusCache &&
      this.statusCache.installed &&
      Date.now() - this.statusCachedAt < STATUS_CACHE_TTL_MS
    ) {
      return this.statusCache;
    }
    if (this.statusInFlight) {
      return this.statusInFlight;
    }
    const generation = this.statusGeneration;
    const binaryPath = this.binaryPath;
    const pending = this.#probeStatus(binaryPath, this.env).then((result) => {
      if (generation === this.statusGeneration && binaryPath === this.binaryPath && result.installed) {
        this.statusCache = result;
        this.statusCachedAt = Date.now();
      }
      return result;
    }).finally(() => {
      if (this.statusInFlight === pending) this.statusInFlight = null;
    });
    this.statusInFlight = pending;
    return pending;
  }

  async #probeStatus(binaryPath, env) {
    const status = await this.#probeVersion(binaryPath, env);
    if (!status.installed || !status.authenticated) return status;
    try {
      const models = await discoverCodexModels({ binaryPath, env, timeoutMs: this.modelDiscoveryTimeoutMs });
      return { ...status, models, modelsSource: 'live', modelDiscoveryError: null };
    } catch (error) {
      const authRequired = AUTH_ERROR_RE.test(error.message);
      return {
        ...status,
        authenticated: authRequired ? false : status.authenticated,
        models: [],
        modelsSource: 'unavailable',
        modelDiscoveryError: error.message,
        message: authRequired
          ? 'Codex CLI needs sign-in. Run `codex login` in your terminal and reconnect.'
          : `${status.message} Live model catalog unavailable.`,
      };
    }
  }

  async #probeVersion(binaryPath, env) {
    try {
      await fs.access(binaryPath, fs.constants.X_OK);
    } catch {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        installed: false,
        authenticated: false,
        binaryPath,
        models: [],
        modelsSource: 'unavailable',
        message: 'Codex CLI not found. Install it (`npm i -g @openai/codex`) or set CODEX_BIN.',
      };
    }

    return new Promise((resolve) => {
      const spawnOpts = {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath)) {
        spawnOpts.shell = true;
      }
      const child = spawn(binaryPath, ['--version'], spawnOpts);

      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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
          authenticated: false,
          binaryPath,
          models: [],
          modelsSource: 'unavailable',
          message: 'Timed out probing `codex --version`.',
        });
      }, 5000);

      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
      });
      child.on('error', (err) => {
        finish({
          id: this.id,
          label: this.label,
          description: this.description,
          installed: false,
          authenticated: false,
          binaryPath,
          models: [],
          modelsSource: 'unavailable',
          message: `Failed to run codex: ${err.message}`,
        });
      });
      child.on('close', (code) => {
        const version = stripAnsi(stdout || stderr).split('\n')[0]?.trim() || '';
        finish({
          id: this.id,
          label: this.label,
          description: this.description,
          installed: code === 0,
          authenticated: code === 0,
          binaryPath,
          models: [],
          modelsSource: 'unavailable',
          message: code === 0 ? `Ready (${version || 'codex'})` : version || `codex exited with code ${code}`,
        });
      });
    });
  }

  async #connectionTestArgs(cwd, signal) {
    const pluginsDisabled = ['-c', 'features.plugins=false'];
    const { stdout } = await execFileAsync(this.binaryPath, ['mcp', 'list', '--json', ...pluginsDisabled], {
      cwd,
      env: this.env,
      signal,
      timeout: 5000,
    });
    const servers = JSON.parse(stdout);
    if (!Array.isArray(servers) || servers.some((server) => !/^[\w-]+$/.test(server?.name || ''))) {
      throw new Error('Could not isolate the Codex test from configured integrations.');
    }
    return [
      '--ephemeral',
      '-c', 'approval_policy="never"',
      '-c', 'features.shell_tool=false',
      '-c', 'features.unified_exec=false',
      '-c', 'features.hooks=false',
      '-c', 'features.apps=false',
      ...pluginsDisabled,
      '-c', 'web_search="disabled"',
      ...servers.flatMap(({ name }) => ['-c', `mcp_servers.${name}.enabled=false`]),
    ];
  }

  async runStructuredPrompt({
    prompt,
    schema,
    model = '',
    effort = '',
    cwd = os.tmpdir(),
    signal,
    connectionTest = false,
    onEvent = () => {},
  }) {
    const testArgs = connectionTest ? await this.#connectionTestArgs(cwd, signal) : [];
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-tailor-codex-'));
    const schemaPath = path.join(tmpDir, 'schema.json');
    const outPath = path.join(tmpDir, 'last-message.json');

    await fs.writeFile(schemaPath, JSON.stringify(toStrictOpenAiSchema(schema), null, 2), 'utf8');

    const args = [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--output-schema',
      schemaPath,
      '-o',
      outPath,
      ...testArgs,
    ];

    if (model && model !== 'cli-default') {
      args.push('--model', model);
    }
    const effortVal = effort || '';
    if (effortVal) {
      args.push('-c', `model_reasoning_effort="${effortVal}"`);
    }
    args.push('-'); // Read prompt from stdin

    onEvent({ kind: 'status', text: `Running Codex CLI (${model || 'default'})…` });

    try {
      return await new Promise((resolve, reject) => {
        const spawnOpts = {
          cwd: cwd || os.tmpdir(),
          env: this.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        };
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.binaryPath)) {
          spawnOpts.shell = true;
        }
        const child = spawn(this.binaryPath, args, spawnOpts);

        let stdout = '';
        let stderr = '';
        let settled = false;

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

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', (err) => {
          fail(new Error(`Failed to spawn codex (${this.binaryPath}): ${err.message}`));
        });

        child.on('close', async (code) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);

          const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
          if (AUTH_ERROR_RE.test(combined)) {
            this.invalidateStatusCache();
            const err = new Error(
              'Codex CLI is not signed in. Run `codex login` in your terminal (or set OPENAI_API_KEY) and try again.',
            );
            err.code = 'AUTH_REQUIRED';
            reject(err);
            return;
          }

          const fileOut = await fs.readFile(outPath, 'utf8').catch(() => '');
          const data = extractJsonObject(fileOut) || extractJsonObject(stdout);

          if (code !== 0 && !data) {
            const detail = stripAnsi(stderr || stdout).trim().slice(-800);
            reject(new Error(`codex exited with code ${code}: ${detail || 'Unknown error'}`));
            return;
          }

          if (!data) {
            const preview = stripAnsi(fileOut || stdout || stderr).trim().slice(0, 500);
            reject(new Error(`Codex CLI did not return valid structured JSON. Output: ${preview || '(empty)'}`));
            return;
          }

          onEvent({ kind: 'status', text: 'Codex CLI finished' });
          resolve({
            data,
            rawText: fileOut || stdout,
            conversationId: null,
            usage: null,
          });
        });

        child.stdin.end(String(prompt || ''), 'utf8');
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

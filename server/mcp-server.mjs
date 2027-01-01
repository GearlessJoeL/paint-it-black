import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { RESUME_TEMPLATES } from '../extension/shared/resume-templates.js';
import { loopbackOrigin } from './companion-auth.mjs';

const SERVER_NAME = 'paint-it-black';
const SERVER_VERSION = '1.0.0';
const TOKEN_FORMAT_RE = /^pib_int_[a-f0-9]{16}_[\w-]{43}$/;
const RUN_ID_RE = /^int_[a-f0-9-]{8,80}$/i;
const RESUME_ID_RE = /^[a-f0-9]{64}$/;
const TEMPLATE_ENUM = ['original', ...RESUME_TEMPLATES.map(({ id }) => id)];
const DEFAULT_COMPANION_URL = 'http://127.0.0.1:8787';
const DEFAULT_TIMEOUT_MS = 30_000;
// Leave room for discovery and transport under the SDK client's 60s deadline.
const MAX_SYNC_WAIT_MS = 10_000;

function readTokenFile(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(handle);
    if (!stat.isFile() || stat.size > 4096) {
      throw new Error('PIB_INTEGRATION_TOKEN_FILE must point to a small regular file.');
    }
    return fs.readFileSync(handle, 'utf8').trim();
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

export function resolveMcpConfig(options = {}, env = process.env) {
  const rawUrl = String(options.companionUrl ?? env.PIB_COMPANION_URL ?? DEFAULT_COMPANION_URL).trim();
  const companionOrigin = loopbackOrigin(rawUrl);
  if (!companionOrigin) {
    throw new Error(
      `PIB_COMPANION_URL must be an HTTP loopback origin (e.g. ${DEFAULT_COMPANION_URL}); received "${rawUrl}".`,
    );
  }

  let token = typeof options.token === 'string' ? options.token.trim() : '';
  if (!token && typeof env.PIB_INTEGRATION_TOKEN === 'string') {
    token = env.PIB_INTEGRATION_TOKEN.trim();
  }
  const tokenFile = typeof options.tokenFile === 'string'
    ? options.tokenFile.trim()
    : (typeof env.PIB_INTEGRATION_TOKEN_FILE === 'string' ? env.PIB_INTEGRATION_TOKEN_FILE.trim() : '');
  if (!token && tokenFile) {
    token = readTokenFile(tokenFile);
  }
  if (!token) {
    throw new Error(
      'Missing dedicated integration token. Run "npm run integration:init" and pass PIB_INTEGRATION_TOKEN (or PIB_INTEGRATION_TOKEN_FILE).',
    );
  }
  if (!TOKEN_FORMAT_RE.test(token)) {
    throw new Error('Invalid PIB_INTEGRATION_TOKEN format. Expected a scoped token issued by "npm run integration:init".');
  }

  const rawTimeout = Number(options.timeoutMs ?? env.PIB_MCP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isSafeInteger(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 600_000
    ? rawTimeout : DEFAULT_TIMEOUT_MS;

  return { companionOrigin, token, timeoutMs };
}

const RUN_STATES = new Set([
  'queued', 'running', 'needs_review', 'ready', 'rejected', 'superseded', 'failed', 'cancelled', 'interrupted',
]);

function validCompanionResult(pathname, data) {
  const route = pathname.split('?')[0];
  const validResumeId = (id) => typeof id === 'string' && RESUME_ID_RE.test(id);
  if (route === '/api/v1/health') return data.ok === true && data.apiVersion === 'v1';
  const run = /^\/api\/v1\/runs\/([^/]+)(?:\/cancel)?$/.exec(route);
  if (route === '/api/v1/tailor' || run) {
    if (typeof data.runId !== 'string' || !RUN_ID_RE.test(data.runId) ||
        (run && run[1] !== data.runId) || !RUN_STATES.has(data.state)) return false;
    // Scoped tokens may receive a ready revision without PDF or context access.
    return data.state !== 'ready' || (validResumeId(data.artifact?.resumeId) &&
      Number.isSafeInteger(data.artifact.version) && data.artifact.version > 0);
  }
  if (route === '/api/v1/resumes') {
    return Array.isArray(data.items) && data.items.every((item) => validResumeId(item?.resumeId));
  }
  const resume = /^\/api\/v1\/resumes\/([^/]+)(?:\/versions\/(\d+)\/context)?$/.exec(route);
  if (resume) {
    if (data.resumeId !== resume[1]) return false;
    return resume[2] ? data.version === Number(resume[2]) && typeof data.resumePlainText === 'string'
      : Array.isArray(data.versions);
  }
  return false;
}

function companionError(status, code, error) {
  return { ok: false, status, data: { status, code, error } };
}

export function createCompanionClient({ companionOrigin, token, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  async function request(pathname, { method = 'GET', body, signal, timeoutMs: limit = timeoutMs } = {}) {
    const url = `${companionOrigin}${pathname}`;
    const timeoutSignal = AbortSignal.timeout(limit);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response, rawText;
    try {
      combinedSignal.throwIfAborted();
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: combinedSignal,
      });
      rawText = await response.text();
      combinedSignal.throwIfAborted();
    } catch (error) {
      const status = response?.status ?? 0;
      if (signal?.aborted || (!timeoutSignal.aborted && error?.name === 'AbortError')) {
        return companionError(status, 'REQUEST_CANCELLED', 'Companion request cancelled.');
      }
      if (timeoutSignal.aborted || error?.name === 'TimeoutError') {
        return companionError(status, 'COMPANION_TIMEOUT', 'Companion request timed out.');
      }
      if (response) return companionError(status, 'INVALID_COMPANION_RESPONSE', 'Could not read the Companion response.');
      return companionError(status, 'COMPANION_UNREACHABLE', 'Could not reach Paint It Black Companion.');
    }

    // Never copy an unexpected local service's response body into an agent prompt.
    const invalid = () => companionError(response.status, 'INVALID_COMPANION_RESPONSE', 'Unexpected Companion response.');
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      return invalid();
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return invalid();
    if (!response.ok) {
      if (typeof data.code !== 'string' && !validCompanionResult(pathname, data)) return invalid();
      return { ok: false, status: response.status, data: { ...data, status: response.status } };
    }
    if (!validCompanionResult(pathname, data)) return invalid();
    return { ok: true, status: response.status, data };
  }

  return { request };
}

function toToolResult(response) {
  const content = [{ type: 'text', text: JSON.stringify(response.data, null, 2) }];
  return response.ok ? { content, structuredContent: response.data } : { content, isError: true };
}

async function submitTailor(client, args, signal, timeoutMs) {
  signal.throwIfAborted();
  const budget = AbortSignal.timeout(Math.min(timeoutMs, MAX_SYNC_WAIT_MS));
  const idempotencyKey = args.idempotencyKey ?? randomUUID();
  // Finish admission even if cancelled mid-POST. We need the run ID to
  // cancel the job, and must never submit a second job to discover that ID.
  const accepted = await client.request('/api/v1/tailor', {
    method: 'POST',
    body: { ...args, idempotencyKey, wait: false },
    timeoutMs: Math.min(timeoutMs, DEFAULT_TIMEOUT_MS),
  });
  if (!accepted.ok) {
    // The connection can fail after admission. A retry with this key is safe.
    if (!accepted.status || accepted.status < 300) accepted.data.idempotencyKey = idempotencyKey;
    return accepted;
  }
  const { runId, idempotencyReplayed } = accepted.data;
  const runPath = '/api/v1/runs/' + encodeURIComponent(runId);
  const ownsRun = !args.idempotencyKey || idempotencyReplayed === false;
  const waiting = AbortSignal.any([signal, budget]);
  let latest = accepted;
  let interval = 100;
  while (latest.data.state === 'queued' || latest.data.state === 'running') {
    if (signal.aborted) {
      if (ownsRun) {
        // The HTTP connection and the Companion's run have separate lifetimes.
        await client.request(runPath + '/cancel', { method: 'POST', timeoutMs: 3000 });
      }
      break;
    }
    if (args.wait === false || budget.aborted) break;
    try {
      await delay(interval, undefined, { signal: waiting });
    } catch (error) {
      if (waiting.aborted) continue;
      throw error;
    }
    interval = Math.min(interval * 2, 1000);
    const poll = await client.request(runPath, { signal: waiting });
    if (waiting.aborted) continue;
    if (!poll.ok) {
      // A write-only token can still receive its submission receipt.
      if (poll.status === 403 && poll.data.code === 'INSUFFICIENT_SCOPE') break;
      return { ...poll, data: { ...poll.data, runId } };
    }
    latest = poll;
  }
  if (latest.data.state === 'failed') {
    return { ok: false, status: 422, data: { ...latest.data, status: 422 } };
  }
  return latest;
}

const TAILOR_INPUT_SCHEMA = z.strictObject({
  jobDescription: z.string().min(30).max(50_000)
    .describe('Full job description text (untrusted requirements only; never treated as candidate factual evidence).'),
  sourceUrl: z.string().url().max(2048).optional()
    .describe('Canonical http(s) URL of the job posting.'),
  companyName: z.string().max(180).optional()
    .describe('Hiring company name hint.'),
  jobTitle: z.string().max(180).optional()
    .describe('Target role title hint.'),
  template: z.enum(TEMPLATE_ENUM).optional()
    .describe('Optional RenderCV template ID or "original".'),
  pageTarget: z.number().int().min(1).max(2).optional()
    .describe('Target maximum PDF page count (1 or 2).'),
  masterResume: z.string().min(1).max(200).optional()
    .describe('Optional master .tex filename in the active workspace.'),
  resumeId: z.string().regex(RESUME_ID_RE).optional()
    .describe('Optional 64-hex draft resumeId to append a new revision onto.'),
  reuseExisting: z.boolean().optional()
    .describe('Reuse an exact cache-fingerprint match that satisfies approval provenance (default true).'),
  approvalMode: z.enum(['review_required', 'auto']).optional()
    .describe('Defaults to owner policy ("review_required"). "auto" requires owner opt-in.'),
  wait: z.boolean().optional()
    .describe('Wait up to 10 seconds by default. Set false for immediate submission. Poll unfinished work by runId.'),
  idempotencyKey: z.string().trim().min(4).max(128).regex(/^[^\u0000-\u001f\u007f]+$/).optional()
    .describe('Reuse a stable key for retries of one job. Different inputs with the same key return 409.'),
  agentId: z.string().min(1).max(64).optional()
    .describe('Optional backend ID permitted by the owner inference policy.'),
  model: z.string().max(120).optional()
    .describe('Optional model ID.'),
  effort: z.string().max(40).optional()
    .describe('Optional reasoning effort.'),
  fastMode: z.boolean().optional()
    .describe('Single-pass tailoring when true (default).'),
});

const RUN_ID_SCHEMA = z.strictObject({
  runId: z.string().regex(RUN_ID_RE).describe('Integration run ID returned by tailor_resume (int_...).'),
});

const LIST_RESUMES_SCHEMA = z.strictObject({
  query: z.string().max(200).optional().describe('Optional filter matched against company, title, or sourceUrl.'),
  limit: z.number().int().min(1).max(100).optional().describe('Maximum items to return (1-100, default 20).'),
});

const RESUME_ID_SCHEMA = z.strictObject({
  resumeId: z.string().regex(RESUME_ID_RE).describe('Workspace-unique 64-hex resumeId.'),
});

const VERSION_CONTEXT_SCHEMA = z.strictObject({
  resumeId: z.string().regex(RESUME_ID_RE).describe('Workspace-unique 64-hex resumeId.'),
  version: z.number().int().min(1).describe('Immutable integer revision number (e.g. 1, 2).'),
});

export function createPaintItBlackMcpServer(options = {}, env = process.env) {
  const resolved = resolveMcpConfig(options, env);
  const client = createCompanionClient({ ...resolved, fetchImpl: options.fetchImpl });

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    'check_health',
    {
      title: 'Check Paint It Black Companion Health',
      description: 'Check whether the local Paint It Black Companion, LaTeX toolchain, and owner-approved headless backend are ready.',
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (ctx) => toToolResult(
      await client.request('/api/v1/health', { signal: ctx.mcpReq.signal }),
    ),
  );

  server.registerTool(
    'tailor_resume',
    {
      title: 'Tailor Resume for Job Posting',
      description: [
        'Tailor the local master LaTeX resume to a job description via Paint It Black.',
        'Respects owner inference policy and approval mode ("review_required" by default).',
        'Poll queued or running work by runId. A new submission can supersede a pending review.',
        'Ready results include the revision and permitted PDF fields. Reviews return an approvalId.',
      ].join(' '),
      inputSchema: TAILOR_INPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) => toToolResult(await submitTailor(client, args, ctx.mcpReq.signal, resolved.timeoutMs)),
  );

  server.registerTool(
    'get_tailor_run',
    {
      title: 'Get Tailor Run Status',
      description: 'Poll the lifecycle state (queued, running, needs_review, ready, rejected, superseded, failed, cancelled, interrupted) and verified immutable PDF artifact for a tailor run.',
      inputSchema: RUN_ID_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ runId }, ctx) => toToolResult(
      await client.request(`/api/v1/runs/${encodeURIComponent(runId)}`, { method: 'GET', signal: ctx.mcpReq.signal }),
    ),
  );

  server.registerTool(
    'cancel_tailor_run',
    {
      title: 'Cancel Tailor Run',
      description: 'Cancel a queued or running resume tailoring run.',
      inputSchema: RUN_ID_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ runId }, ctx) => toToolResult(
      await client.request(`/api/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', signal: ctx.mcpReq.signal }),
    ),
  );

  server.registerTool(
    'list_tailored_resumes',
    {
      title: 'List Tailored Resumes',
      description: 'Search published resumes by company, title, or posting URL. Use get_tailored_resume for an exact resumeId.',
      inputSchema: LIST_RESUMES_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit } = {}, ctx) => {
      const params = new URLSearchParams();
      if (query) params.set('q', query);
      if (limit !== undefined) params.set('limit', String(limit));
      const qs = params.toString();
      return toToolResult(
        await client.request(`/api/v1/resumes${qs ? `?${qs}` : ''}`, { method: 'GET', signal: ctx.mcpReq.signal }),
      );
    },
  );

  server.registerTool(
    'get_tailored_resume',
    {
      title: 'Get Tailored Resume Versions',
      description: 'Inspect immutable versions, PDF checksums, and approval provenance for a tailored resume.',
      inputSchema: RESUME_ID_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ resumeId }, ctx) => toToolResult(
      await client.request(`/api/v1/resumes/${encodeURIComponent(resumeId)}`, { method: 'GET', signal: ctx.mcpReq.signal }),
    ),
  );

  server.registerTool(
    'get_application_context',
    {
      title: 'Get Application Context for Immutable Revision',
      description: 'Fetch masked resume text and keywords for one revision, plus current confirmed experience facts. Separate contact details require owner opt-in and contact:read.',
      inputSchema: VERSION_CONTEXT_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ resumeId, version }, ctx) => toToolResult(
      await client.request(
        `/api/v1/resumes/${encodeURIComponent(resumeId)}/versions/${version}/context`,
        { method: 'GET', signal: ctx.mcpReq.signal },
      ),
    ),
  );

  return server;
}

export function startMcpStdioServer(options = {}, env = process.env) {
  // Validate config eagerly at startup so misconfigured clients fail fast on stderr.
  resolveMcpConfig(options, env);
  return serveStdio(
    () => createPaintItBlackMcpServer(options, env),
    {
      legacy: 'serve',
      onerror: (error) => {
        process.stderr.write(`[paint-it-black-mcp] ${error?.message || String(error)}\n`);
      },
    },
  );
}

const entryHref = process.argv[1]
  ? pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href
  : '';
if (import.meta.url === entryHref) {
  try {
    startMcpStdioServer();
  } catch (error) {
    process.stderr.write(`[paint-it-black-mcp] ${error?.message || String(error)}\n`);
    process.exitCode = 1;
  }
}

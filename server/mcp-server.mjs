import fs from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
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
const DEFAULT_TIMEOUT_MS = 210_000;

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

export function createCompanionClient({ companionOrigin, token, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  async function request(pathname, { method = 'GET', body, headers = {}, signal } = {}) {
    const url = `${companionOrigin}${pathname}`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: combinedSignal,
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        data: {
          code: 'COMPANION_UNREACHABLE',
          error: `Could not reach Paint It Black Companion at ${companionOrigin}: ${error?.message || String(error)}`,
        },
      };
    }

    const rawText = await response.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = { code: 'INVALID_COMPANION_RESPONSE', error: rawText.slice(0, 500) || `HTTP ${response.status}` };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        data: data && typeof data === 'object'
          ? { status: response.status, ...data }
          : { status: response.status, code: 'COMPANION_ERROR', error: String(data || `HTTP ${response.status}`) },
      };
    }
    return { ok: true, status: response.status, data };
  }

  return { request };
}

function toToolResult(response) {
  if (!response.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(response.data, null, 2) }],
    };
  }
  const payload = response.data && typeof response.data === 'object' && !Array.isArray(response.data)
    ? response.data : { result: response.data };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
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
    .describe('Wait synchronously for completion/review staging (default true). Set false to return 202 runId immediately.'),
  idempotencyKey: z.string().min(4).max(128).optional()
    .describe('Caller-supplied idempotency key reserved before enqueueing (409 on conflict with different inputs).'),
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
    async (_args, extra) => toToolResult(
      await client.request('/api/v1/health', { method: 'GET', signal: extra?.signal }),
    ),
  );

  server.registerTool(
    'tailor_resume',
    {
      title: 'Tailor Resume for Job Posting',
      description: [
        'Tailor the local master LaTeX resume to a job description via Paint It Black.',
        'Respects owner inference policy and approval mode ("review_required" by default).',
        'Returns an immutable { resumeId, version, pdfPath, pdfSha256 } artifact when state is "ready", or approvalId when state is "needs_review".',
      ].join(' '),
      inputSchema: TAILOR_INPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, extra) => {
      const { idempotencyKey, wait = true, ...payload } = args;
      const body = { ...payload, wait };
      const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
      return toToolResult(
        await client.request('/api/v1/tailor', { method: 'POST', body, headers, signal: extra?.signal }),
      );
    },
  );

  server.registerTool(
    'get_tailor_run',
    {
      title: 'Get Tailor Run Status',
      description: 'Poll the lifecycle state (queued, running, needs_review, ready, rejected, superseded, failed, cancelled, interrupted) and verified immutable PDF artifact for a tailor run.',
      inputSchema: RUN_ID_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ runId }, extra) => toToolResult(
      await client.request(`/api/v1/runs/${encodeURIComponent(runId)}`, { method: 'GET', signal: extra?.signal }),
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
    async ({ runId }, extra) => toToolResult(
      await client.request(`/api/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', signal: extra?.signal }),
    ),
  );

  server.registerTool(
    'list_tailored_resumes',
    {
      title: 'List Tailored Resumes',
      description: 'List published tailored resumes in the local Paint It Black archive by workspace-unique resumeId.',
      inputSchema: LIST_RESUMES_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit } = {}, extra) => {
      const params = new URLSearchParams();
      if (query) params.set('q', query);
      if (limit !== undefined) params.set('limit', String(limit));
      const qs = params.toString();
      return toToolResult(
        await client.request(`/api/v1/resumes${qs ? `?${qs}` : ''}`, { method: 'GET', signal: extra?.signal }),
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
    async ({ resumeId }, extra) => toToolResult(
      await client.request(`/api/v1/resumes/${encodeURIComponent(resumeId)}`, { method: 'GET', signal: extra?.signal }),
    ),
  );

  server.registerTool(
    'get_application_context',
    {
      title: 'Get Application Context for Immutable Revision',
      description: 'Fetch contact-masked resume text, matched/missing keywords, and confirmed master Experience Library facts for an exact immutable { resumeId, version } to ground job application answers.',
      inputSchema: VERSION_CONTEXT_SCHEMA,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ resumeId, version }, extra) => toToolResult(
      await client.request(
        `/api/v1/resumes/${encodeURIComponent(resumeId)}/versions/${version}/context`,
        { method: 'GET', signal: extra?.signal },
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

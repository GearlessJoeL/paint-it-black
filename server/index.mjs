import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { URL, pathToFileURL } from 'node:url';
import { COMPANION_API_MAJOR, createCompanionAuth, createManualPairingCode, PAIRING_NONCE_HEADER, PAIRING_PROOF_HEADER } from './companion-auth.mjs';
import { buildToolEnv, listMasterResumes, loadConfig } from './config.mjs';
import { createDefaultRegistry } from './agents/registry.mjs';
import { formatExperienceWithAgent } from './experience-formatter.mjs';
import { ExperienceLibrary, ExperienceLibraryError, experienceTargets } from './experience-library.mjs';
import { createManualTexCompiler } from './manual-tex-compiler.mjs';
import { TailorService } from './tailor-service.mjs';
import { createTailorRuns } from './tailor-runs.mjs';
import { createResumeSetup } from './resume-setup.mjs';
import { createResumeLibraryRoutes } from './resume-library-routes.mjs';
import { createIntegrationFacade } from './integration-facade.mjs';
import { createIntegrationRoutes } from './integration-routes.mjs';
import { saveChatExperience } from './structured-edit-experiences.mjs';
import { ConnectionTestError, testAgentConnection } from './test-connection.mjs';

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, WWW-Authenticate, X-Paint-It-Black-API');
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function writeSseEvent(res, eventName, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function readExperienceMaster(config, requested, { editing = false } = {}) {
  const masters = config.resumeConfigured ? listMasterResumes(config.resumeRepoDir) : [];
  const preferred = requested ?? config.resumeMasterFilename;
  const master = preferred == null ? masters[0] : masters.find(({ filename }) => filename === preferred);
  if (!master) {
    if (editing) throw new ExperienceLibraryError('The selected resume changed. Reload the experience library and try again.', 409);
    if (requested !== null) throw new ExperienceLibraryError('The selected master resume was not found.', 404);
    return {};
  }
  try {
    return { masterPath: master.path, masterTex: await fs.readFile(master.path, 'utf8') };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new ExperienceLibraryError('The selected resume changed. Reload the experience library and try again.', 409);
    }
    throw new ExperienceLibraryError('Could not read the selected master resume.', 500);
  }
}

function requireExperienceJson(req) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
    throw new ExperienceLibraryError('The experience request must use application/json.', 415);
  }
}

export function createCompanionServer({ config: customConfig, registry: customRegistry, manualTexCompiler, folderPicker, authenticator } = {}) {
  const config = loadConfig(customConfig);
  const auth = authenticator || createCompanionAuth({ dataDir: config.dataDir });
  const env = buildToolEnv(config);
  const registry = customRegistry || createDefaultRegistry({ config, env });
  const experienceLibrary = new ExperienceLibrary({ dataDir: config.dataDir });
  const renderer = manualTexCompiler || createManualTexCompiler({ config });
  const service = new TailorService({ config, registry, experienceLibrary, renderer });
  const runs = createTailorRuns(config.dataDir);
  const resumeSetup = createResumeSetup({ config, registry, folderPicker });
  const libraryRoutes = createResumeLibraryRoutes({
    config, registry, service, experienceLibrary, resumeSetup, sendJson, readJsonBody,
    manualTexCompiler: renderer,
  });
  const integrationFacade = createIntegrationFacade({
    config, registry, service, experienceLibrary, libraryRoutes,
  });
  const integrationRoutes = createIntegrationRoutes({
    facade: integrationFacade, sendJson, readJsonBody,
  });

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const requestOrigin = auth.requestOrigin(req);
    if (!requestOrigin) {
      sendJson(res, 403, { error: 'Open the local companion from Paint It Black.' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', requestOrigin);
    } catch {
      sendJson(res, 400, { error: 'Invalid request URL.' });
      return;
    }
    const pathname = url.pathname;

    if (pathname.startsWith('/api/v1/')) {
      if (origin) {
        sendJson(res, 403, {
          error: 'Browser-originated requests are not allowed on /api/v1 endpoints.',
          code: 'ORIGIN_FORBIDDEN',
        });
        return;
      }
      const authContext = typeof auth.verifyIntegration === 'function'
        ? auth.verifyIntegration(req, requestOrigin)
        : null;
      if (!authContext) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        sendJson(res, 401, {
          error: 'A valid integration token is required for /api/v1 endpoints.',
          code: 'INTEGRATION_AUTH_REQUIRED',
        });
        return;
      }
      try {
        await integrationRoutes.handleExternal(req, res, url, authContext);
      } catch (err) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, err.statusCode || 400, {
            error: err.message || 'Bad request',
            code: err.code || 'INTEGRATION_ERROR',
          });
        }
      }
      return;
    }

    if (!auth.originAllowed(origin)) {
      sendJson(res, 403, { error: 'Open the local companion from Paint It Black.' });
      return;
    }

    setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/ping') {
        const proof = auth.proof(requestOrigin, req.headers[PAIRING_NONCE_HEADER]);
        if (proof) res.setHeader(PAIRING_PROOF_HEADER, proof);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pair/redeem') {
        if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
          sendJson(res, 415, { error: 'Send pairing requests as JSON.' });
          return;
        }
        const body = await readJsonBody(req, 1024);
        const pairing = auth.redeem(requestOrigin, typeof body?.code === 'string' ? body.code : '');
        if (!pairing) {
          sendJson(res, 401, { error: 'The pairing code is invalid, expired, or already used.', code: 'COMPANION_PAIRING_REQUIRED' });
          return;
        }
        sendJson(res, 200, pairing);
        return;
      }

      if (/^Bearer pib_int_/i.test(req.headers.authorization || '')) {
        sendJson(res, 403, {
          error: 'Integration tokens may only access /api/v1 endpoints.',
          code: 'INTEGRATION_ROUTE_FORBIDDEN',
        });
        return;
      }

      if (!auth.verify(req, requestOrigin)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        sendJson(res, 401, { error: 'Reconnect Paint It Black to the local companion.', code: 'COMPANION_PAIRING_REQUIRED' });
        return;
      }

      res.setHeader('X-Paint-It-Black-API', String(COMPANION_API_MAJOR));
      if (req.method === 'GET' && pathname === '/api/pair/session') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (await integrationRoutes.handleOwnerApprovals(req, res, url)) return;

      if (await libraryRoutes.handle(req, res, url)) return;

      if (req.method === 'GET' && pathname === '/api/setup/status') {
        sendJson(res, 200, await resumeSetup.getStatus());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/archive') {
        const body = await readJsonBody(req, 16 * 1024);
        sendJson(res, 200, await libraryRoutes.withLibraryMutation(() => resumeSetup.setArchive(body)));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/archive/pick') {
        const body = await readJsonBody(req, 16 * 1024);
        sendJson(res, 200, await resumeSetup.pickArchiveFolder(body));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/setup/resume/pdf') {
        const review = url.searchParams.get('review');
        if (!review && !config.resumeConfigured) {
          sendJson(res, 404, { error: 'Choose and import your resume first.' });
          return;
        }
        const filename = config.resumeMasterFilename?.replace(/\.tex$/i, '.pdf') || 'resume.pdf';
        const bytes = review ? await resumeSetup.readReviewPdf(review) : await fs.readFile(path.join(config.resumeRepoDir, filename));
        res.writeHead(200, {
          'Content-Type': 'application/pdf', 'Content-Length': bytes.length,
          'Content-Disposition': 'inline; filename="resume.pdf"', 'Cache-Control': 'no-store',
        });
        res.end(bytes);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/resume') {
        const body = await readJsonBody(req, 12 * 1024 * 1024);
        const imported = await libraryRoutes.importResume(body);
        sendJson(res, 200, imported);
        return;
      }

      if (req.method === 'POST' && ['/api/setup/resume/activate', '/api/setup/resume/discard'].includes(pathname)) {
        const { reviewId } = await readJsonBody(req, 4096) || {};
        const activate = pathname.endsWith('/activate');
        const result = await libraryRoutes.withLibraryMutation(() => activate
          ? resumeSetup.activateReviewedImport(reviewId) : resumeSetup.discardReviewedImport(reviewId));
        if (activate) service.env = buildToolEnv(config);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const health = await service.getHealth({
          forceRefresh, inferencePolicy: url.searchParams.get('inferencePolicy'), warmCandidate: url.searchParams.get('warmCandidate') === '1',
        });
        sendJson(res, 200, health);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/experiences') {
        const resumeId = url.searchParams.get('resumeId');
        const master = url.searchParams.get('master');
        const { masterPath, masterTex } = resumeId === null
          ? await readExperienceMaster(config, master)
          : await libraryRoutes.readExperienceMaster(resumeId, master);
        sendJson(res, 200, await experienceLibrary.review(masterPath, masterTex));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/experiences') {
        requireExperienceJson(req);
        const body = await readJsonBody(req, 16 * 1024);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            typeof body.master !== 'string' || typeof body.revision !== 'string' ||
            (body.resumeId !== undefined && typeof body.resumeId !== 'string')) {
          throw new ExperienceLibraryError('Select a master and load its current experience library before editing.');
        }
        const result = await libraryRoutes.withLibraryMutation(async () => {
          const { masterPath, masterTex } = body.resumeId === undefined
            ? await readExperienceMaster(config, body.master, { editing: true })
            : await libraryRoutes.readExperienceMaster(body.resumeId, body.master);
          return experienceLibrary.mutate(masterPath, masterTex, body);
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/experiences/format') {
        requireExperienceJson(req);
        const body = await readJsonBody(req, 16 * 1024);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            typeof body.master !== 'string' || typeof body.targetKey !== 'string' ||
            typeof body.text !== 'string' || (body.resumeId !== undefined && typeof body.resumeId !== 'string')) {
          throw new ExperienceLibraryError('Select a resume target and enter an experience note before formatting.');
        }
        const { masterTex } = body.resumeId === undefined
          ? await readExperienceMaster(config, body.master, { editing: true })
          : await libraryRoutes.readExperienceMaster(body.resumeId, body.master);
        const target = experienceTargets(masterTex).find(({ key }) => key === body.targetKey);
        if (!target) throw new ExperienceLibraryError('Choose an available resume target.');
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const result = await formatExperienceWithAgent(registry, {
          text: body.text,
          target,
          masterTex,
          agentId: body.agentId,
          model: body.model,
          effort: body.effort,
          apiProvider: body.apiProvider,
          apiKey: body.apiKey,
          apiBaseUrl: body.apiBaseUrl,
          inferencePolicy: body.inferencePolicy,
        }, AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]));
        if (!res.destroyed) sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/experience') {
        requireExperienceJson(req);
        const body = await readJsonBody(req, 2 * 1024);
        sendJson(res, 200, await saveChatExperience(registry, body));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/confirm-edit') {
        requireExperienceJson(req);
        const body = await readJsonBody(req, 4 * 1024);
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const result = await libraryRoutes.confirmPendingEdit(body, { signal: abort.signal });
        if (!res.destroyed) sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/preview-confirm') {
        requireExperienceJson(req);
        const body = await readJsonBody(req, 32 * 1024);
        const abort = new AbortController();
        res.once('close', () => { if (!res.writableEnded) abort.abort(); });
        const result = await libraryRoutes.previewPendingEdit(body, { signal: abort.signal });
        if (!res.destroyed) sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/discard-confirm') {
        requireExperienceJson(req);
        const body = await readJsonBody(req, 2 * 1024);
        const result = libraryRoutes.discardPendingEdit(body);
        if (!res.destroyed) sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/models/local') {
        const body = await readJsonBody(req, 16 * 1024);
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            ['baseUrl', 'apiKey', 'inferencePolicy'].some((key) => body[key] !== undefined && typeof body[key] !== 'string')) {
          throw new Error('Provide a model server URL and optional API key.');
        }
        const api = registry.get('api');
        if (!api?.discoverLocalModels) {
          sendJson(res, 503, { error: 'Local model discovery is unavailable. Enter a model ID manually.' });
          return;
        }
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const models = await api.discoverLocalModels({
          baseUrl: body.baseUrl, apiKey: body.apiKey, inferencePolicy: body.inferencePolicy, signal: controller.signal,
        }).catch((error) => {
          if (!controller.signal.aborted) throw error;
          return [];
        });
        if (!controller.signal.aborted) sendJson(res, 200, { models });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-connection') {
        const body = await readJsonBody(req, 16 * 1024).catch(() => null);
        if (body === null) {
          if (!res.destroyed) sendJson(res, 400, { error: 'Send valid connection settings and try again.' });
          return;
        }
        const disconnected = new AbortController();
        res.once('close', () => disconnected.abort());
        const slowReasoning = body?.agentId === 'antigravity' &&
          typeof body.effort === 'string' && /^(xhigh|max)$/i.test(body.effort);
        const timeout = AbortSignal.timeout(slowReasoning ? 75_000 : 45_000);
        const signal = AbortSignal.any([disconnected.signal, timeout]);
        const onTimeout = () => {
          if (!res.destroyed && !res.writableEnded) {
            sendJson(res, 504, { error: 'The connection test timed out. Try a lower reasoning effort or check that the selected backend is responding.' });
          }
        };
        timeout.addEventListener('abort', onTimeout, { once: true });
        try {
          await testAgentConnection(registry, body, signal);
          if (!signal.aborted) sendJson(res, 200, { ok: true });
        } catch (error) {
          if (!signal.aborted) {
            const expected = error instanceof ConnectionTestError;
            sendJson(res, expected ? 400 : 500, {
              error: expected ? error.message : 'The companion could not run the connection test. Restart it and try again.',
            });
          }
        } finally {
          timeout.removeEventListener('abort', onTimeout);
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/warmup') {
        const body = await readJsonBody(req);
        const warm = await service.warmup(body);
        sendJson(res, 200, warm);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reconnect') {
        const body = await readJsonBody(req);
        const health = await service.reconnect(body);
        sendJson(res, 200, health);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/history') {
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20)));
        const items = await service.listHistory(limit);
        sendJson(res, 200, { items });
        return;
      }

      // Download generated PDF by in-memory job ID
      const jobPdfMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/pdf$/);
      if (req.method === 'GET' && jobPdfMatch) {
        const job = service.getJob(decodeURIComponent(jobPdfMatch[1]));
        if (!job) {
          sendJson(res, 404, { error: 'Job not found' });
          return;
        }
        const pdfBytes = await fs.readFile(job.pdfPath);
        const inline = url.searchParams.get('inline') === '1';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdfBytes.length,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${job.pdfFilename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(pdfBytes);
        return;
      }

      // Fetch full tailored details + revision list (powers Quick PDF Review for history items)
      const tailoredDetailsMatch = pathname.match(/^\/api\/tailored\/([a-z0-9][a-z0-9-]*)\/details$/);
      if (req.method === 'GET' && tailoredDetailsMatch) {
        const details = await service.getTailoredDetails(tailoredDetailsMatch[1]);
        if (!details) {
          sendJson(res, 404, { error: 'Tailored resume not found' });
          return;
        }
        sendJson(res, 200, details);
        return;
      }

      // Download a specific historical revision PDF (v1, v2, ...)
      const revPdfMatch = pathname.match(/^\/api\/tailored\/([a-z0-9][a-z0-9-]*)\/revisions\/(\d+)\/pdf$/);
      if (req.method === 'GET' && revPdfMatch) {
        const resolved = await service.resolveRevisionPdf(revPdfMatch[1], Number(revPdfMatch[2]));
        if (!resolved) {
          sendJson(res, 404, { error: 'Revision PDF not found' });
          return;
        }
        const pdfBytes = await fs.readFile(resolved.pdfPath);
        const inline = url.searchParams.get('inline') === '1';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdfBytes.length,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${resolved.pdfFilename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(pdfBytes);
        return;
      }

      // Restore an earlier revision as the active draft on disk
      const revRestoreMatch = pathname.match(/^\/api\/tailored\/([a-z0-9][a-z0-9-]*)\/revisions\/(\d+)\/restore$/);
      if (req.method === 'POST' && revRestoreMatch) {
        const restored = await libraryRoutes.restoreRevision(revRestoreMatch[1], Number(revRestoreMatch[2]));
        sendJson(res, 200, restored);
        return;
      }

      // Download generated PDF by tailored folder slug (persists across server restarts)
      const tailoredPdfMatch = pathname.match(/^\/api\/tailored\/([a-z0-9][a-z0-9-]*)\/pdf$/);
      if (req.method === 'GET' && tailoredPdfMatch) {
        const resolved = await service.resolveHistoryPdf(tailoredPdfMatch[1]);
        if (!resolved) {
          sendJson(res, 404, { error: 'Tailored PDF not found' });
          return;
        }
        const pdfBytes = await fs.readFile(resolved.pdfPath);
        const inline = url.searchParams.get('inline') === '1';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdfBytes.length,
          'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${resolved.pdfFilename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(pdfBytes);
        return;
      }

      const runAction = /^\/api\/runs\/([a-z0-9_-]{8,100})(?:\/(cancel|events))?$/i.exec(pathname);
      if (runAction && req.method === 'POST' && runAction[2] === 'cancel') {
        const status = await runs.cancel(runAction[1]);
        sendJson(res, status ? 200 : 404, status || { error: 'Run not found.' });
        return;
      }
      if (runAction && req.method === 'GET' && runAction[2] !== 'cancel') {
        const run = await runs.recoverCompleted(await runs.read(runAction[1]), libraryRoutes.recoverRunResult);
        if (run && runAction[2] === 'events') watchRun(run, res);
        else sendJson(res, run ? 200 : 404, run?.status || { error: 'Run not found.' });
        return;
      }

      // Reopening the panel can attach to the same run without restarting a provider request.
      if (
        req.method === 'POST' &&
        (pathname === '/api/tailor' || pathname === '/api/regenerate' || pathname === '/api/chat')
      ) {
        const body = await readJsonBody(req);

        if (typeof body?.runId === 'string' && body.runId) {
          const record = await runs.start(body.runId, pathname, body, (options) =>
            libraryRoutes.runJob(pathname, body, { ...options, durable: true }));
          const run = await runs.recoverCompleted(record, libraryRoutes.recoverRunResult);
          if (!res.destroyed) watchRun(run, res);
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        const abortController = new AbortController();
        // Only abort if the response stream terminates early before finishing.
        // Note: on POST requests, req emits 'close' as soon as the request body finishes reading,
        // so we listen to `res.on('close')` rather than `req.on('close')`!
        res.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });

        // Keepalive SSE comment every 15s so Chrome never times out long agent runs
        const keepalive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(': keepalive\n\n');
          }
        }, 15_000);

        try {
          await libraryRoutes.runJob(pathname, body, {
            signal: abortController.signal,
            emit: (eventName, data) => writeSseEvent(res, eventName, data),
          });
        } catch (err) {
          writeSseEvent(res, 'error', {
            code: err.code || 'TAILOR_FAILED',
            message: err.message || 'Request failed',
          });
        } finally {
          clearInterval(keepalive);
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) sendJson(res, err.statusCode || 400, {
        error: err.message || 'Bad request',
        ...(err.statusCode && err.code && { code: err.code }),
        ...(Array.isArray(err.diagnostics) && { diagnostics: err.diagnostics }),
      });
    }
  });

  function watchRun(run, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    writeSseEvent(res, 'run', { ...run.status });
    for (const [event, data] of run.events?.values() || []) writeSseEvent(res, event, data);
    if (!run.completion || !['running', 'cancelling'].includes(run.status.state)) {
      res.end();
      return;
    }
    const listener = (event, data) => {
      writeSseEvent(res, event, data);
      if (event === 'run') res.end();
    };
    const keepalive = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
    }, 15_000);
    run.listeners.add(listener);
    res.on('close', () => {
      clearInterval(keepalive);
      run.listeners.delete(listener);
    });
  }

  server.once('listening', () => { void libraryRoutes.probeEditor().catch(() => {}); });
  server.on('close', () => {
    integrationFacade.dispose();
    libraryRoutes.disposeEditor();
    registry.disposeAll?.();
  });

  return { server, config, service, registry };
}

// Start server when executed directly
const entryHref = process.argv[1]
  ? pathToFileURL(fsSync.realpathSync(path.resolve(process.argv[1]))).href
  : '';
if (import.meta.url === entryHref) {
  const { server, config } = createCompanionServer();
  server.listen(config.port, config.host, () => {
    console.log(`[resume-tailor] Companion Server (${process.platform}) listening on http://${config.host}:${config.port}`);
    console.log(`[resume-tailor] Resume repository: ${config.resumeRepoDir}`);
    console.log(`[resume-tailor] Antigravity CLI:   ${config.agyBin}`);
    if (process.argv.includes('--pair')) {
      const { port } = server.address();
      const origin = `http://127.0.0.1:${port}`;
      const code = createManualPairingCode({ dataDir: config.dataDir, origin });
      console.log(`[resume-tailor] One-time code for loopback port ${port} (expires in five minutes): ${code}`);
    }
  });
}

import { COMPANION_API_MAJOR } from './companion-auth.mjs';
import { integrationError } from './integration-store.mjs';

const RUN_ROUTE = /^\/api\/v1\/runs\/(int_[a-f0-9-]{8,80})(?:\/(cancel))?$/i;
const RESUME_DETAIL_ROUTE = /^\/api\/v1\/resumes\/([a-f0-9]{64})$/;
const VERSION_ASSET_ROUTE = /^\/api\/v1\/resumes\/([a-f0-9]{64})\/versions\/([1-9]\d*)\/(pdf|context)$/;
const OWNER_APPROVAL_ROUTE = /^\/api\/integration\/approvals\/(apr_[a-f0-9-]{8,80})\/(pdf|approve|reject)$/i;

function requireScope(authContext, scope) {
  if (!authContext?.scopes?.has(scope)) {
    throw integrationError(
      `Integration token lacks required scope "${scope}".`,
      'INSUFFICIENT_SCOPE',
      403,
    );
  }
}

function requireJson(req) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
    throw integrationError('Send integration requests as application/json.', 'UNSUPPORTED_MEDIA_TYPE', 415);
  }
}

function sendPdfBytes(res, { bytes, pdfFilename, pdfSha256 }) {
  const safeName = String(pdfFilename || 'resume.pdf').replace(/[\r\n\u0000"]/g, '_');
  const asciiName = safeName.replace(/[^\x20-\x7E]/g, '_');
  const utf8Name = encodeURIComponent(safeName).replace(/[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16));
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': bytes.length,
    'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Paint-It-Black-API': String(COMPANION_API_MAJOR),
    ...(pdfSha256 && { ETag: `"${pdfSha256}"`, 'X-Paint-It-Black-PDF-SHA256': pdfSha256 }),
  });
  res.end(bytes);
}

export function createIntegrationRoutes({ facade, sendJson, readJsonBody }) {
  async function handleExternal(req, res, url, authContext) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/v1/')) return false;

    res.setHeader('X-Paint-It-Black-API', String(COMPANION_API_MAJOR));

    if (req.method === 'GET' && pathname === '/api/v1/health') {
      sendJson(res, 200, await facade.getHealth());
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/v1/tailor') {
      requireScope(authContext, 'tailor:write');
      requireJson(req);
      const body = await readJsonBody(req, 256 * 1024);
      const idempotencyKeyHeader = typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key'] : '';
      const result = await facade.submitTailor(body, { authContext, idempotencyKeyHeader });
      sendJson(res, result.statusCode, result.body);
      return true;
    }

    const runMatch = RUN_ROUTE.exec(pathname);
    if (runMatch) {
      const [, runId, action] = runMatch;
      if (req.method === 'GET' && !action) {
        requireScope(authContext, 'runs:read');
        sendJson(res, 200, await facade.getRun(runId, { scopes: authContext.scopes }));
        return true;
      }
      if (req.method === 'POST' && action === 'cancel') {
        requireScope(authContext, 'tailor:write');
        sendJson(res, 200, await facade.cancelRun(runId, { scopes: authContext.scopes }));
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/v1/resumes') {
      requireScope(authContext, 'resumes:list');
      const query = url.searchParams.get('q') || '';
      const limit = Number(url.searchParams.get('limit') || 20);
      sendJson(res, 200, await facade.listResumes({ query, limit }));
      return true;
    }

    const detailMatch = RESUME_DETAIL_ROUTE.exec(pathname);
    if (detailMatch && req.method === 'GET') {
      requireScope(authContext, 'resumes:list');
      sendJson(res, 200, await facade.getResumeDetails(detailMatch[1]));
      return true;
    }

    const assetMatch = VERSION_ASSET_ROUTE.exec(pathname);
    if (assetMatch && req.method === 'GET') {
      const [, resumeId, versionText, kind] = assetMatch;
      const version = Number(versionText);
      if (kind === 'pdf') {
        requireScope(authContext, 'pdf:read');
        const asset = await facade.readVersionPdf(resumeId, version);
        sendPdfBytes(res, asset);
        return true;
      }
      if (kind === 'context') {
        requireScope(authContext, 'context:read');
        sendJson(res, 200, await facade.readVersionContext(resumeId, version, { scopes: authContext.scopes }));
        return true;
      }
    }

    sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}`, code: 'ROUTE_NOT_FOUND' });
    return true;
  }

  async function handleOwnerApprovals(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/api/integration/approvals' && !pathname.startsWith('/api/integration/approvals/')) {
      return false;
    }

    if (req.method === 'GET' && pathname === '/api/integration/approvals') {
      const status = url.searchParams.get('status') || 'pending';
      sendJson(res, 200, await facade.listOwnerApprovals({ status }));
      return true;
    }

    const match = OWNER_APPROVAL_ROUTE.exec(pathname);
    if (match) {
      const [, approvalId, action] = match;
      if (req.method === 'GET' && action === 'pdf') {
        const asset = await facade.readOwnerApprovalPdf(approvalId);
        sendPdfBytes(res, asset);
        return true;
      }
      if (req.method === 'POST' && action === 'approve') {
        sendJson(res, 200, await facade.approvePending(approvalId));
        return true;
      }
      if (req.method === 'POST' && action === 'reject') {
        const body = req.headers['content-type'] ? await readJsonBody(req, 4096) : {};
        sendJson(res, 200, await facade.rejectPending(approvalId, { reason: body?.reason || '' }));
        return true;
      }
    }

    sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}`, code: 'ROUTE_NOT_FOUND' });
    return true;
  }

  return { handleExternal, handleOwnerApprovals };
}

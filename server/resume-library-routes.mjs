import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { buildToolEnv, listMasterResumes } from './config.mjs';
import { ResumeLibrary } from './resume-library.mjs';
import { activateResumeMaster, MAX_RESUME_UPLOAD_BYTES } from './resume-setup.mjs';
import { resumeItemId } from './resume-workspaces.mjs';
import { TailorService } from './tailor-service.mjs';

const ACTION_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/(load|trash|restore|pdf|tex)$/;
const VERSION_RESTORE_ROUTE = /^\/api\/resumes\/([a-f0-9]{64})\/revisions\/(\d+)\/restore$/;
const TAILOR_METHODS = {
  '/api/chat': 'runChatTurn', '/api/regenerate': 'runRegenerateJob', '/api/tailor': 'runTailorJob',
};

function fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function presentDraft(draft, workspace) {
  if (!draft?.folderSlug) return draft;
  const resumeId = resumeItemId('draft', workspace, draft.folderSlug);
  const downloadUrl = `/api/resumes/${resumeId}/pdf`;
  return {
    ...draft, resumeId, downloadUrl, tailoredDownloadUrl: downloadUrl,
    revisions: (draft.revisions || []).map((revision) => ({ ...revision, pdfUrl: `${downloadUrl}?version=${revision.version}` })),
  };
}

function versionNumber(value) {
  if (value === null) return undefined;
  const version = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(version) || version < 1) fail(400, 'Invalid resume version.');
  return version;
}

async function openAsset(asset) {
  if (!asset) fail(404, 'This resume file is unavailable.');
  const file = await fs.open(asset.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) fail(404, 'This resume file is unavailable.');
    throw error;
  });
  try {
    const [stat, current, location] = await Promise.all([
      file.stat(), fs.lstat(asset.path).catch(() => null), fs.realpath(asset.path).catch(() => null),
    ]);
    if (!stat.isFile() || !current?.isFile() || location !== asset.path ||
        current.dev !== stat.dev || current.ino !== stat.ino) fail(404, 'This resume file is unavailable.');
    return { file, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function sendAsset(res, asset, type, inline) {
  const { file, size } = await openAsset(asset);
  const filename = path.basename(asset.filename).replace(/[\r\n\u0000]/g, '');
  const asciiName = filename.replace(/[^\x20-\x7E]|["\\]/g, '_');
  const utf8Name = encodeURIComponent(filename.toWellFormed()).replace(/[!'()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16));
  try {
    res.writeHead(200, {
      'Content-Type': type === 'pdf' ? 'application/pdf' : 'text/plain; charset=utf-8',
      'Content-Length': size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(file.createReadStream(), res);
  } finally {
    await file.close().catch(() => {});
  }
}

export function createResumeLibraryRoutes({ config, registry, service, resumeSetup, sendJson, readJsonBody }) {
  const library = new ResumeLibrary({ config, activateMaster: (item) =>
    activateResumeMaster(config, item.workspace, { filename: item.masterFilename }) });
  const activeWorkspaces = new Set();
  let pendingJobs = 0;
  let mutatingLibrary = false;

  async function exclusive(task) {
    if (mutatingLibrary || pendingJobs) fail(409, 'Wait for the current resume operation to finish.');
    mutatingLibrary = true;
    try { return await task(); } finally { mutatingLibrary = false; }
  }

  async function importResume(body) {
    const result = await resumeSetup.importResume(body);
    service.env = buildToolEnv(config);
    return result;
  }

  function scopedService(workspace) {
    return new TailorService({ config: { ...config, resumeRepoDir: workspace,
      resumeLibraryRoots: [...new Set([config.resumeRepoDir, ...(config.resumeLibraryRoots || [])])] }, registry });
  }

  async function loadItem(item, settings) {
    if (!item.canLoad) fail(409, 'This resume is available for preview and export. Its editable source is unavailable.');
    if (item.kind === 'draft') {
      const draft = await scopedService(item.workspace).getTailoredDetails(item.folderSlug);
      if (!draft) fail(409, 'This draft could not be opened. Refresh the resume list.');
      return { kind: 'draft', resumeId: item.id, draft: presentDraft({ ...draft, masterUsed: item.masterFilename }, item.workspace) };
    }
    if (item.kind === 'master') {
      return { kind: 'master', resumeId: item.id, masterFilename: item.masterFilename, name: item.name };
    }

    const format = item.files.tex ? 'tex' : 'pdf';
    const asset = await library.asset(item.id, format);
    const { file, size } = await openAsset(asset);
    let contentBase64;
    try {
      if (size > MAX_RESUME_UPLOAD_BYTES) fail(400, 'Choose a resume smaller than 8 MB to import.');
      contentBase64 = (await file.readFile()).toString('base64');
    } finally {
      await file.close();
    }
    const imported = await importResume({ ...settings, activate: false, format, filename: asset.filename, contentBase64 });
    const workspace = await fs.realpath(imported.resumeRepoDir);
    return { kind: 'master', resumeId: resumeItemId('source', workspace, 'resume'),
      masterFilename: 'resume.tex', name: imported.filename };
  }

  async function handle(req, res, url) {
    if (url.pathname !== '/api/resumes' && !url.pathname.startsWith('/api/resumes/')) return false;
    if (req.headers.origin && !req.headers.origin.startsWith('chrome-extension://')) {
      fail(403, 'Open the resume library in the Chrome extension.');
    }

    if (req.method === 'GET' && url.pathname === '/api/resumes') {
      sendJson(res, 200, await library.list());
      return true;
    }

    const restore = VERSION_RESTORE_ROUTE.exec(url.pathname);
    const action = ACTION_ROUTE.exec(url.pathname);
    if (req.method === 'GET' && action && ['pdf', 'tex'].includes(action[2])) {
      const version = versionNumber(url.searchParams.get('version'));
      const asset = await library.asset(action[1], action[2], version);
      await sendAsset(res, asset, action[2], url.searchParams.get('inline') === '1');
      return true;
    }

    if (req.method === 'POST' && (restore || action && ['load', 'trash', 'restore'].includes(action[2]))) {
      if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        fail(415, 'Send resume actions as JSON.');
      }
      const body = await readJsonBody(req, 16 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid resume action.');
      const result = await exclusive(async () => {
        const id = (restore || action)[1];
        if (!restore && action[2] === 'restore') return library.restore(id);
        if (!restore && action[2] === 'trash') return library.trash(id, { replacementId: body.replacementId });
        const item = await library.lookup(id);
        if (!item) fail(404, 'This resume is no longer in the library.');
        if (!restore) return loadItem(item, body);
        if (item.kind !== 'draft') fail(400, 'Choose a version of a tailored draft.');
        const version = versionNumber(restore[2]);
        const draft = await scopedService(item.workspace).restoreRevision(item.folderSlug, version);
        return presentDraft(draft, item.workspace);
      });
      sendJson(res, 200, result);
      return true;
    }
    fail(404, 'Resume library route not found.');
  }

  async function runJob(pathname, body, options) {
    if (mutatingLibrary) fail(409, 'Wait for the resume library operation to finish.');
    pendingJobs += 1;
    let workspace;
    let reserved = false;
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid resume request.');
      const item = body.resumeId ? await library.lookup(body.resumeId) : null;
      if (body.resumeId && (!item?.canLoad || !['draft', 'master'].includes(item.kind))) {
        fail(409, 'The selected resume source is unavailable. Load it again from Resumes.');
      }
      if (!item && !body.folderSlug && config.resumeMasterFilename &&
          !listMasterResumes(config.resumeRepoDir).some(({ filename }) => filename === config.resumeMasterFilename)) {
        fail(409, 'The active master is unavailable. Choose another resume.');
      }
      workspace = item?.workspace || await fs.realpath(config.resumeRepoDir).catch(() => path.resolve(config.resumeRepoDir));
      if (activeWorkspaces.has(workspace)) fail(409, 'A resume operation is already running in this workspace.');
      activeWorkspaces.add(workspace);
      reserved = true;
      const request = item ? { ...body, masterResume: item.masterFilename,
        folderSlug: item.kind === 'draft' ? item.folderSlug : '' } : body;
      const tailor = item ? scopedService(workspace) : service;
      return await tailor[TAILOR_METHODS[pathname]](request, {
        signal: options.signal,
        emit: (event, payload) => options.emit(event, event === 'done' ? presentDraft(payload, workspace) : payload),
      });
    } finally {
      if (reserved) activeWorkspaces.delete(workspace);
      pendingJobs -= 1;
    }
  }

  return { handle, runJob, importResume: (body) => exclusive(() => importResume(body)),
    restoreRevision: (slug, version) => exclusive(() => service.restoreRevision(slug, version)) };
}

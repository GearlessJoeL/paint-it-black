import { createHash, randomBytes } from 'node:crypto';
import { experienceProvenance, matchesSavedExperience, overlayExperience, unwrapExperience } from './experience-overlay.mjs';
import { describeStructuredEditDocument } from './structured-edit-document.mjs';

export { COMPANION_EXTENSION_ORIGIN as RESUME_EDITOR_ORIGIN } from './companion-auth.mjs';

const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const RECEIPT_TTL = 15 * 60_000;
const RENDER_TIMEOUT = 20_000;
const ID = /^[a-z0-9_-]{8,100}$/i;

function fail(statusCode, message, code) {
  throw Object.assign(new Error(message), { statusCode, code });
}

function conflict() {
  fail(409, 'The active resume changed. Copy your edits or load the latest TeX.', 'RESUME_VERSION_CONFLICT');
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function activeVersion(item) {
  return item.activeVersion ?? item.versions.at(-1)?.version ?? 1;
}

function printablePdf(compiled) {
  return compiled?.ok && Buffer.isBuffer(compiled.pdf) && compiled.pdf.length > 0 &&
    compiled.pdf.length <= MAX_PDF_BYTES && compiled.pdf.subarray(0, 5).toString() === '%PDF-';
}

function compileError(diagnostics = []) {
  const error = new Error(diagnostics[0]?.message || 'LaTeX could not generate a PDF within the render limits.');
  throw Object.assign(error, { statusCode: 422, diagnostics });
}

export function createResumeEditor({ compiler, library, experienceLibrary, readSource, readExperienceMaster, readJobDescription = async () => '', publish, stageCandidate }) {
  const receipts = new Map();
  let active;
  let pending;

  async function getBase(resumeId, requestedVersion) {
    const item = await library.lookup(resumeId);
    if (!item) fail(404, 'This resume is no longer available.');
    const latest = activeVersion(item);
    const version = requestedVersion ?? latest;
    const historical = version !== latest;
    const revision = item.versions.find((entry) => entry.version === version);
    if (historical && !revision) fail(404, 'This revision is unavailable.');
    const asset = historical || item.kind === 'legacy' ? revision?.files.tex : item.files.tex;
    if (!asset) fail(404, 'This revision has no TeX source.', 'NO_TEX_SOURCE');
    const bytes = await readSource(asset);
    const unwrapped = unwrapExperience(bytes.toString('utf8'));
    const fingerprint = createHash('sha256').update(String(version) + '\0').update(bytes).digest('hex');
    return {
      item, bytes, version, fingerprint, unwrapped,
      writable: item.kind === 'draft' && item.canLoad && bytes.length <= MAX_SOURCE_BYTES,
    };
  }

  async function editorBase(resumeId, version) {
    const head = await getBase(resumeId);
    const selected = version !== undefined && version !== head.version ? await getBase(resumeId, version) : head;
    const fingerprint = selected === head ? head.fingerprint : hash(`${selected.fingerprint}\0${head.fingerprint}`);
    return { head, selected, fingerprint };
  }

  async function read(resumeId, { version } = {}) {
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) fail(400, 'Invalid resume version.');
    const { head, selected: base, fingerprint } = await editorBase(resumeId, version);
    const status = head.writable && base.writable ? await compiler.status() : null;
    return {
      latex: base.unwrapped.latex, version: base.version, fingerprint,
      editable: status?.ready === true, hasExperience: Boolean(base.unwrapped.usage),
      ...(status && !status.ready ? { reason: status.reason } : {}),
      ...(base.bytes.length > MAX_SOURCE_BYTES ? { reason: 'This source exceeds the 512 KiB editor limit.' } : {}),
    };
  }

  function schedule(scope, requestSignal, work) {
    if (active && active.scope !== scope) fail(409, 'Another preview is rendering. Try again when it finishes.', 'RENDER_BUSY');
    return new Promise((resolve, reject) => {
      const request = { scope, requestSignal, work, resolve, reject, abort: new AbortController() };
      if (!active) {
        void run(request);
      } else {
        active.abort.abort(new Error('A newer render replaced this request.'));
        pending?.reject(Object.assign(new Error('A newer render replaced this request.'), { statusCode: 409, code: 'RENDER_SUPERSEDED' }));
        pending = request;
      }
    });
  }

  async function run(request) {
    active = request;
    const signal = AbortSignal.any([request.requestSignal, request.abort.signal]);
    try {
      signal.throwIfAborted();
      request.resolve(await request.work(signal, Date.now() + RENDER_TIMEOUT));
    } catch (error) {
      request.reject(request.abort.signal.aborted
        ? Object.assign(new Error('A newer render replaced this request.'), { statusCode: 409, code: 'RENDER_SUPERSEDED' })
        : error);
    } finally {
      active = null;
      const next = pending;
      pending = null;
      if (next) void run(next);
    }
  }

  function pruneReceipts() {
    for (const [id, entry] of receipts) {
      if (entry.expires <= Date.now() && !entry.saving) receipts.delete(id);
    }
  }

  function storeReceipt(receipt) {
    pruneReceipts();
    const evict = (match) => {
      const oldest = [...receipts].find(([, entry]) => !entry.saving && match(entry));
      if (!oldest) fail(409, 'The preview cache is busy. Try again.');
      receipts.delete(oldest[0]);
    };
    while ([...receipts.values()].filter((entry) => entry.resumeId === receipt.resumeId).length >= 2) {
      evict((entry) => entry.resumeId === receipt.resumeId);
    }
    while (receipts.size >= 8 || [...receipts.values()].reduce((size, entry) => size + entry.size, receipt.size) > MAX_CACHE_BYTES) {
      evict(() => true);
    }
    const id = randomBytes(24).toString('base64url');
    receipts.set(id, { ...receipt, expires: Date.now() + RECEIPT_TTL });
    return id;
  }

  async function render(resumeId, { version, fingerprint, latex, editorId, disableExperience = true, pageTarget = 1, replacesId }, signal) {
    if (!Number.isSafeInteger(version) || version < 1 || !/^[0-9a-f]{64}$/.test(fingerprint || '') ||
        typeof editorId !== 'string' || !ID.test(editorId) || typeof disableExperience !== 'boolean' ||
        !Number.isSafeInteger(pageTarget) || pageTarget < 1 ||
        typeof latex !== 'string' || !latex.trim() || Buffer.byteLength(latex) > MAX_SOURCE_BYTES) {
      fail(400, 'Provide a resume version, page target, and up to 512 KiB of TeX.');
    }
    if (/%\s*paint-it-black-experience\b/i.test(latex)) fail(400, 'The editor source contains a reserved experience marker.');
    const status = await compiler.status();
    if (!status.ready) fail(503, status.reason || 'Isolated TeX compilation is unavailable.');

    return schedule(JSON.stringify([resumeId, editorId]), signal, async (renderSignal, deadline) => {
      const { head, selected: base, fingerprint: currentFingerprint } = await editorBase(resumeId, version);
      if (!head.writable || !base.writable || fingerprint !== currentFingerprint) conflict();
      let archivedTex = latex;
      let compiled = await compiler.compile({ latex, signal: renderSignal, deadline });
      renderSignal.throwIfAborted();
      if (!printablePdf(compiled)) compileError(compiled?.diagnostics);

      let experienceStatus = 'none';
      let applied = null;
      let experience = null;
      if (base.unwrapped.usage) {
        const previous = base.unwrapped;
        if (disableExperience) {
          experienceStatus = 'disabled';
        } else {
          const context = await readExperienceMaster(resumeId, base.item.masterFilename).catch(() => null);
          const entries = context ? await experienceLibrary.confirmed(context.masterPath).catch(() => []) : [];
          const entry = entries.find(({ id, targetKey }) => id === previous.usage.id && targetKey === previous.usage.targetKey);
          let overlay;
          experienceStatus = entry ? 'target_changed' : 'unavailable';
          if (entry) {
            try {
              overlay = overlayExperience({
                entries: [entry], masterLatex: unwrapExperience(context.masterTex).latex,
                latex, previous, companyName: base.item.companyName,
                jobDescription: await readJobDescription(base.item),
              });
            } catch {
              experienceStatus = 'unavailable';
            }
          }
          if (overlay) {
            const candidate = await compiler.compile({ latex: overlay.latex, signal: renderSignal, deadline }).catch(() => null);
            renderSignal.throwIfAborted();
            experienceStatus = 'compile_failed';
            if (printablePdf(candidate)) {
              experienceStatus = 'overflow';
              if (candidate.logSummary.pageCount <= pageTarget && !candidate.logSummary.hasSevereOverfull) {
                compiled = { ...candidate, diagnostics: [] };
                archivedTex = overlay.latex;
                experience = experienceProvenance(overlay.usage);
                applied = { ...entry, masterFingerprint: hash(context.masterTex), masterFilename: base.item.masterFilename };
                experienceStatus = 'applied';
              }
            }
          }
        }
      }

      renderSignal.throwIfAborted();
      const current = await getBase(resumeId);
      if (!current.writable || current.fingerprint !== head.fingerprint) conflict();
      const { pdf, logSummary } = compiled;
      const rendered = { pdf, logSummary, latex: archivedTex, experience };
      const canSave = Number.isSafeInteger(logSummary.pageCount) && logSummary.pageCount > 0;
      const staged = canSave && stageCandidate ? await stageCandidate(resumeId, {
        baseVersion: head.version, baseFingerprint: head.fingerprint, rendered, pageTarget,
        mode: 'manual', replacesId, applied, changeSummary: ['Edited LaTeX in the Resume Viewer.'],
      }) : null;
      const renderId = canSave ? storeReceipt({
        resumeId, editorId, fingerprint: head.fingerprint, version: head.version, applied,
        rendered, pageTarget, candidateId: staged?.id,
        size: pdf.length + Buffer.byteLength(archivedTex),
      }) : null;
      const aiTargetsLost = describeStructuredEditDocument(base.unwrapped.latex).targets.length > 0 &&
        describeStructuredEditDocument(latex).targets.length === 0;
      return {
        pdfBase64: pdf.toString('base64'), renderId, candidate: staged, pageCount: logSummary.pageCount,
        pageTarget, canSave, experienceStatus, aiTargetsLost,
        diagnostics: compiled.diagnostics || [],
      };
    });
  }

  async function save(resumeId, { renderId, editorId, pageTarget }) {
    if (pageTarget !== undefined && (!Number.isSafeInteger(pageTarget) || pageTarget < 1)) {
      fail(400, 'Choose a valid page target.');
    }
    pruneReceipts();
    const receipt = typeof renderId === 'string' && receipts.get(renderId);
    if (!receipt || receipt.resumeId !== resumeId || receipt.editorId !== editorId || receipt.expires <= Date.now()) {
      fail(410, 'This rendered preview expired. Render the TeX again before saving.', 'RENDER_EXPIRED');
    }
    if (receipt.result) return receipt.result;
    if (receipt.saving) return receipt.saving;
    receipt.saving = publish(resumeId, async (service, item) => {
      const base = await getBase(resumeId);
      if (!base.writable || base.fingerprint !== receipt.fingerprint ||
          base.version !== receipt.version || item.workspace !== base.item.workspace) conflict();
      async function checkExperience() {
        if (!receipt.applied) return;
        const context = await readExperienceMaster(resumeId, receipt.applied.masterFilename).catch(() => null);
        const confirmed = context ? await experienceLibrary.confirmed(context.masterPath).catch(() => []) : [];
        if (!context || hash(context.masterTex) !== receipt.applied.masterFingerprint ||
            !confirmed.some((entry) => matchesSavedExperience(entry, receipt.applied))) {
          fail(409, 'The experience used in this preview changed. Render the TeX again before saving.', 'RENDER_STALE');
        }
      }
      return service.saveManualRevision({
        folderSlug: base.item.folderSlug, masterFilename: base.item.masterFilename, base,
        rendered: receipt.rendered, checkExperience, candidateId: receipt.candidateId,
        pageTarget: pageTarget ?? receipt.pageTarget,
      });
    });
    try {
      receipt.result = await receipt.saving;
      receipt.rendered = null;
      receipt.size = 0;
      return receipt.result;
    } finally {
      receipt.saving = null;
    }
  }

  const expiryTimer = setInterval(pruneReceipts, 60_000);
  expiryTimer.unref();
  function dispose() {
    clearInterval(expiryTimer);
    receipts.clear();
    active?.abort.abort();
    pending?.reject(Object.assign(new Error('The companion stopped.'), { statusCode: 503 }));
    pending = null;
  }
  return { read, render, save, dispose, probe: () => compiler.status() };
}

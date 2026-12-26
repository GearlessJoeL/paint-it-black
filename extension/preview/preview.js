import { renderNativePdfFrame } from './native-pdf-viewer.js';
import { computeTexWindowUpdate } from './window-layout.js';
import { displayUrlHost, safeHttpUrl } from '../sidepanel/resume-positions.js';
import { onPdfSaved, publishReviewActivity } from '../sidepanel/review-activity.js';
import { draftPdfPath, draftRestorePath, resumeFilePath } from '../resume-artifacts.js';
import { companionFetch } from '../companion-client.js';
import { candidateAction, GAP_PREVIEW_KEY, reviewDigest } from '../resume-candidates.js';
import { fetchPdf, pdfTabUrl, savePdfAs } from '../pdf-files.js';
import { normalizeServerUrl } from '../settings-store.js';
import { createTexEditor, revisionAssets, viewerDocumentKey } from './tex-editor.js';
import { applyI18n, initLanguageFromStorage, isZh, normalizeLanguage, setLanguage, t } from '../shared/i18n.js';

const state = {
  session: null,
  pdf: null,
  savingCandidate: false,
  pendingSession: undefined,
  restoring: false,
  texLayoutOpen: false,
  savedWindowBounds: null,
  windowResizeQueue: Promise.resolve(),
};

const els = {
  previewMain: document.getElementById('preview-main'),
  title: document.getElementById('preview-title'),
  filename: document.getElementById('preview-filename'),
  pageBadge: document.getElementById('preview-page-badge'),
  toolbar: document.getElementById('preview-toolbar'),
  btnSaveAs: document.getElementById('btn-save-as'),
  btnMoreActions: document.getElementById('btn-more-actions'),
  moreMenu: document.getElementById('preview-more-menu'),
  btnOpenTab: document.getElementById('btn-open-tab'),
  btnOpenJobPost: document.getElementById('btn-open-job-post'),
  btnCopyPath: document.getElementById('btn-copy-path'),
  revisionBar: document.getElementById('revision-bar'),
  restoreInline: document.getElementById('restore-inline'),
  restoreText: document.getElementById('restore-text'),
  btnRestore: document.getElementById('btn-restore'),
  regenBanner: document.getElementById('regen-banner'),
  regenProgress: document.getElementById('regen-progress'),
  regenMessage: document.getElementById('regen-message'),
  pending: document.getElementById('viewer-pending'),
  btnPending: document.getElementById('btn-view-pending-job'),
  previewStage: document.getElementById('preview-stage'),
  candidateStatus: document.getElementById('pdf-candidate-status'),
  candidateLabel: document.getElementById('pdf-candidate-label'),
  candidateTarget: document.getElementById('pdf-page-target'),
  btnApplyCandidate: document.getElementById('btn-apply-candidate'),
  btnDiscardCandidate: document.getElementById('btn-discard-candidate'),
  notesDetails: document.getElementById('notes-details'),
  notesPill: document.getElementById('notes-pill'),
  matchedList: document.getElementById('matched-list'),
  missingList: document.getElementById('missing-list'),
  changesWrap: document.getElementById('changes-wrap'),
  changesList: document.getElementById('changes-list'),
  toolbarStatus: document.getElementById('toolbar-status'),
};

const tex = createTexEditor({
  onViewChange({ redraw = true } = {}) {
    updateToolbarEnabled();
    updatePageBadge();
    if (redraw) renderPdf();
  },
  onLayoutChange: syncWindowWidthForTexLayout,
  onCommit: (session, result) => publishSavedRevision(session, result, 'saveTex'),
  onDiscard: discardCandidate,
  onRefresh: refreshArchive,
  pageTargetForSave: () => Number(els.candidateTarget.value) || currentPageTarget(),
  announce,
});

function syncWindowWidthForTexLayout(targetOpen) {
  const open = Boolean(targetOpen);
  if (open === state.texLayoutOpen) return state.windowResizeQueue;
  state.texLayoutOpen = open;

  state.windowResizeQueue = state.windowResizeQueue.then(async () => {
    try {
      if (!chrome?.windows?.getCurrent || !chrome?.windows?.update) return;
      const win = await chrome.windows.getCurrent();
      const { update, savedBounds } = computeTexWindowUpdate({
        open,
        windowInfo: win,
        screenBounds: globalThis.screen,
        savedBounds: state.savedWindowBounds,
      });
      state.savedWindowBounds = savedBounds;
      if (update && typeof win?.id === 'number') {
        await chrome.windows.update(win.id, update);
      }
    } catch {
      // Ignore window API errors (e.g. closing window or OS bounds constraints)
    }
  });
  return state.windowResizeQueue;
}

function announce(msg) {
  els.toolbarStatus.textContent = '';
  requestAnimationFrame(() => {
    els.toolbarStatus.textContent = msg;
  });
}

function getBaseUrl() {
  return normalizeServerUrl(state.session?.serverUrl);
}

function getSavedPdfUrl() {
  const result = state.session?.result;
  if (!result) return '';
  const version = state.session.viewingVersion || result.activeVersion;
  if (result.resumeId && version) {
    return revisionAssets(result, version).hasPdf ? `${getBaseUrl()}${resumeFilePath(result.resumeId, 'pdf', version)}` : '';
  }
  if (version === result.retrievedVersion) {
    return result.hasPdf === false ? '' : `${getBaseUrl()}${result.downloadUrl || draftPdfPath(result, version)}`;
  }
  if (version === result.activeVersion && result.activeHasPdf !== undefined) {
    return result.activeHasPdf ? `${getBaseUrl()}${result.activePdfUrl || draftPdfPath(result, version)}` : '';
  }
  const revision = Array.isArray(result.revisions) && result.revisions.find((entry) => entry.version === version);
  if ((revision ? revision.hasPdf : result.hasPdf) === false) return '';
  return `${getBaseUrl()}${draftPdfPath(result, version)}`;
}

function getCurrentPdfUrl() {
  const pending = remoteCandidate();
  return tex.currentPdf()?.url || (pending?.pdfUrl && `${getBaseUrl()}${pending.pdfUrl}`) || getSavedPdfUrl();
}

function remoteCandidate() {
  const { result, viewingVersion } = state.session || {};
  return (viewingVersion ?? result?.activeVersion) === result?.activeVersion ? result?.candidate : null;
}

function currentPageTarget() {
  return state.session?.result?.pageTarget ?? 1;
}

function canApplyCandidate() {
  const local = tex.currentPdf();
  return !state.savingCandidate && !tex.isMutationPending() && (local ? local.canSave && !local.stale
    : Boolean(remoteCandidate() && !remoteCandidate().conflict && remoteCandidate().review?.kind !== 'job-gaps'));
}

function updateToolbarEnabled() {
  const setEnabled = (button, enabled) => {
    if (enabled) button.removeAttribute('aria-disabled');
    else button.setAttribute('aria-disabled', 'true');
  };
  const hasPreview = Boolean(getCurrentPdfUrl());
  const candidate = tex.currentPdf() || remoteCandidate();
  const hasSavedPdf = hasPreview && !candidate && !tex.isMutationPending() && !state.savingCandidate;
  const requiresConfirmation = Boolean(candidate?.templateId || candidate?.review?.kind === 'job-gaps');
  setEnabled(els.btnSaveAs, hasSavedPdf || (!requiresConfirmation && canApplyCandidate()));
  els.btnSaveAs.title = requiresConfirmation ? t('preview.applyBeforeDownload') : '';
  els.btnSaveAs.textContent = candidate && !requiresConfirmation ? t('common.saveDownloadPdf') : t('common.savePdf');
  setEnabled(els.btnOpenTab, hasSavedPdf);
  const result = state.session?.result;
  const pathVersion = result?.retrievedVersion || result?.activeVersion;
  setEnabled(els.btnCopyPath, hasSavedPdf && result?.pdfPath && (!state.session.viewingVersion ||
    state.session.viewingVersion === pathVersion));
}

function updatePageBadge() {
  const local = tex.currentPdf();
  const candidate = local || remoteCandidate();
  const rendering = !tex.isOpen() && tex.isRendering();
  const statusInfo = !tex.isOpen() ? tex.statusInfo() : { text: '', error: false };
  const inlineError = !candidate && !rendering && statusInfo.error ? statusInfo.text : '';
  els.candidateStatus.hidden = !candidate && !rendering && !inlineError;
  els.candidateStatus.toggleAttribute('data-error', Boolean(inlineError));
  els.candidateLabel.textContent = rendering ? t('preview.renderingTemplate')
    : inlineError ? inlineError
      : candidate?.conflict ? t('preview.draftChangedPreview')
        : candidate?.stale ? t('preview.earlierRenderUnsaved')
          : local?.templateName ? t('preview.templateUnsavedPreview', { name: local.templateName })
            : t('preview.unsavedPreview');
  const gaps = candidate?.review?.kind === 'job-gaps';
  if (gaps && !candidate.conflict) {
    els.candidateLabel.textContent = (isZh() || candidate.review.zh)
      ? '扬长避短 · 检查 PDF 后请回到侧栏确认应用'
      : t('preview.jobGapsSidePanel');
  }
  els.btnApplyCandidate.hidden = !candidate || rendering || gaps || (Boolean(local) && tex.isOpen());
  els.btnApplyCandidate.disabled = !canApplyCandidate();
  els.btnDiscardCandidate.hidden = !candidate || rendering;
  els.btnDiscardCandidate.disabled = state.savingCandidate || tex.isMutationPending();
  const pageTarget = currentPageTarget();
  els.candidateTarget.hidden = !candidate || candidate.pageCount <= pageTarget;
  const candidateId = local?.renderId || candidate?.id || '';
  const langKey = isZh() ? 'zh' : 'en';
  if (els.candidateTarget.dataset.candidateId !== candidateId ||
      els.candidateTarget.dataset.target !== String(pageTarget) ||
      els.candidateTarget.dataset.lang !== langKey) {
    const previousValue = els.candidateTarget.value;
    els.candidateTarget.dataset.candidateId = candidateId;
    els.candidateTarget.dataset.target = String(pageTarget);
    els.candidateTarget.dataset.lang = langKey;
    els.candidateTarget.replaceChildren(new Option(t('preview.keepPageTarget', { count: pageTarget }), String(pageTarget)));
    if (candidate && candidate.pageCount > pageTarget) {
      els.candidateTarget.add(new Option(t('preview.allowPages', { count: candidate.pageCount }), String(candidate.pageCount)));
    }
    if ([...els.candidateTarget.options].some((opt) => opt.value === previousValue)) {
      els.candidateTarget.value = previousValue;
    }
  }
  const result = state.session?.result;
  const version = state.session?.viewingVersion || result?.activeVersion;
  const revision = result?.revisions?.find((entry) => entry.version === version);
  const pageCount = candidate ? candidate.pageCount : revision?.pageCount ?? result?.pageCount;
  const overfull = candidate ? 0 : revision?.overfullHboxCount ?? result?.overfullHboxCount;
  els.pageBadge.hidden = !getCurrentPdfUrl() || !pageCount;
  const unit = pageCount === 1 ? t('sp.pageUnitOne') : t('sp.pageUnitMany');
  const overfullText = overfull ? t('preview.overfullBadge', { count: overfull }) : '';
  els.pageBadge.textContent = t('preview.pageBadge', { count: pageCount, unit, overfull: overfullText });
  els.pageBadge.className = pageCount <= pageTarget && !overfull ? 'pill pill-success' : 'pill pill-warn';
}

function renderNotes(source) {
  const matched = source?.matchedKeywords || [];
  const missing = source?.missingKeywords || [];
  const changes = source?.changeSummary || [];

  els.matchedList.replaceChildren();
  els.missingList.replaceChildren();
  els.changesList.replaceChildren();

  if (matched.length === 0 && missing.length === 0 && changes.length === 0) {
    els.notesDetails.hidden = true;
    return;
  }

  els.notesDetails.hidden = false;
  els.notesPill.textContent = t('preview.notesSummary', { matched: matched.length, missing: missing.length });

  for (const kw of matched.slice(0, 24)) {
    const li = document.createElement('li');
    li.textContent = kw;
    els.matchedList.append(li);
  }
  if (missing.length === 0) {
    const li = document.createElement('li');
    li.textContent = t('preview.noneReported');
    els.missingList.append(li);
  } else {
    for (const kw of missing.slice(0, 18)) {
      const li = document.createElement('li');
      li.textContent = kw;
      els.missingList.append(li);
    }
  }

  if (changes.length > 0) {
    els.changesWrap.hidden = false;
    for (const note of changes) {
      const li = document.createElement('li');
      li.textContent = note;
      els.changesList.append(li);
    }
  } else {
    els.changesWrap.hidden = true;
  }
}

function renderRevisions() {
  const result = state.session?.result;
  if (!result) {
    els.revisionBar.hidden = true;
    els.restoreInline.hidden = true;
    return;
  }

  const revisions = Array.isArray(result.revisions) ? result.revisions : [];
  const activeVersion = result.activeVersion || (revisions.length ? revisions.at(-1).version : 1);
  const viewingVersion = state.session.viewingVersion || activeVersion;

  els.revisionBar.replaceChildren();
  if (revisions.length === 0) {
    els.revisionBar.hidden = true;
    els.restoreInline.hidden = true;
    return;
  }

  if (revisions.length <= 1) {
    els.revisionBar.hidden = revisions.length === 0;
  } else {
    els.revisionBar.hidden = false;
  }
  for (const rev of revisions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rev-pill';
    btn.textContent = rev.version === activeVersion ? t('preview.activeRevLabel', { version: rev.version }) : `v${rev.version}`;
    btn.setAttribute('aria-pressed', String(rev.version === viewingVersion));
    const assets = revisionAssets(result, rev.version);
    btn.disabled = !assets.hasPdf && !assets.hasTex;
    if (btn.disabled) btn.title = t('preview.revUnavailable');
    btn.addEventListener('click', async () => {
      const selected = state.session;
      if (!selected) return;
      await updateDisplayedSession(selected, () => ({ viewingVersion: rev.version }));
    });
    els.revisionBar.append(btn);
  }

  const revision = revisions.find(({ version }) => version === viewingVersion);
  const canRestore = !result.readOnly && viewingVersion !== activeVersion && revision && revision.hasPdf !== false && revision.hasTex !== false;
  els.restoreInline.hidden = !canRestore;
  if (canRestore) {
    els.restoreText.textContent = t('preview.viewingVersion', { viewing: viewingVersion, active: activeVersion });
    els.btnRestore.textContent = t('common.restoreAsLatest');
  }
}

function sameOwner(first, second) {
  return first?.result && second?.result && viewerDocumentKey(first) === viewerDocumentKey(second) &&
    first.ownerSessionKey === second.ownerSessionKey;
}

function sameBase(first, second) {
  return sameOwner(first, second) && first.revisionNonce === second.revisionNonce &&
    first.result.activeVersion === second.result.activeVersion;
}

async function updateOwnedPreviewSession(previous, update) {
  return navigator.locks.request('paint-it-black-preview-session', async () => {
    const { previewSession } = await chrome.storage.session.get('previewSession');
    const current = previewSession || (await chrome.storage.local.get('lastPreviewSession')).lastPreviewSession;
    if (!sameOwner(current, previous)) return false;
    const patch = update(current);
    if (!patch) return false;
    const next = { ...current, ...patch };
    await chrome.storage.session.set({ previewSession: next });
    await chrome.storage.local.set({ lastPreviewSession: next });
    return true;
  });
}

async function updateDisplayedSession(previous, update) {
  if (await updateOwnedPreviewSession(previous, update)) return true;
  // A dirty editor can stay on its old job after the sidebar changes jobs.
  // A local view update in that case must leave the sidebar's owner intact.
  if (state.pendingSession !== undefined && sameOwner(state.session, previous)) {
    const patch = update(state.session);
    if (!patch) return false;
    await applySession({ ...state.session, ...patch }, { keepPending: true });
    return true;
  }
  return false;
}

async function recordActivity(session, action, details) {
  try {
    await publishReviewActivity(session, action, details);
  } catch {
    // A chat storage failure must not report a successful revision or download as failed.
    announce(t('preview.activitySaveError'));
  }
}

async function publishSavedRevision(previous, result, action) {
  const nonce = Date.now();
  const serverUrl = normalizeServerUrl(previous.serverUrl);
  const commit = { serverUrl, resumeId: result.resumeId, result, nonce };
  await chrome.storage.session.set({ resumeRevisionCommitted: commit });
  await updateDisplayedSession(previous, (current) => sameBase(current, previous) ? {
    result,
    viewingVersion: current.viewingVersion === previous.viewingVersion ? result.activeVersion : current.viewingVersion,
    revisionNonce: nonce,
    lastCommitNonce: nonce,
  } : null);
  announce(t('preview.savedRevision', { version: result.activeVersion }));
  await recordActivity(previous, action, { version: result.activeVersion });
}

async function refreshArchive(previous) {
  const serverUrl = normalizeServerUrl(previous.serverUrl);
  const resumeId = previous.result.resumeId;
  const response = await companionFetch(serverUrl, `/api/resumes/${encodeURIComponent(resumeId)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.draft?.resumeId !== resumeId) {
    throw new Error(response.status < 500 && data?.error || t('preview.reloadFailed'));
  }
  const applied = await updateDisplayedSession(previous, (current) => sameBase(current, previous) &&
    current.viewingVersion === previous.viewingVersion ? {
      result: data.draft,
      viewingVersion: data.draft.activeVersion,
      revisionNonce: Date.now(),
    } : null);
  if (!applied) throw new Error(t('preview.resumeChangedReload'));
}

function clearPdf() {
  state.pdf?.controller.abort();
  if (state.pdf?.blobUrl) URL.revokeObjectURL(state.pdf.blobUrl);
  state.pdf = null;
}

function showPdfStatus(message) {
  const status = document.createElement('p');
  status.className = 'pdf-placeholder';
  status.textContent = message;
  els.previewStage.replaceChildren(status);
}

async function renderPdf({ forceReload = false } = {}) {
  const result = state.session?.result;
  const resource = getCurrentPdfUrl();
  if (!forceReload && state.pdf?.resource === resource) return;
  clearPdf();
  if (!result || !resource) {
    showPdfStatus(t('preview.noPdfForRevision'));
    return;
  }
  const request = { resource, controller: new AbortController(), blobUrl: '' };
  state.pdf = request;
  try {
    let url = resource;
    const candidate = remoteCandidate();
    let gapPdf;
    if (!resource.startsWith('blob:')) {
      showPdfStatus(t('preview.openingPdf'));
      const pdf = await fetchPdf(getBaseUrl(), resource, { signal: request.controller.signal });
      if (state.pdf !== request) return;
      if (candidate?.review?.kind === 'job-gaps') gapPdf = pdf;
      url = request.blobUrl = URL.createObjectURL(pdf);
    }
    renderNativePdfFrame({ pdfUrl: url, containerEl: els.previewStage,
      title: t('preview.pdfFrameTitle', { filename: result.pdfFilename || 'PDF' }) });
    // A pending popup or a failed fetch is not a preview. Signal only the
    // exact PDF mounted for this candidate, never the PDF bytes themselves.
    if (gapPdf) {
      els.previewStage.querySelector('iframe.pdf-native-frame').addEventListener('load', async () => {
        try {
          const pdfHash = await reviewDigest(await gapPdf.arrayBuffer());
          if (state.pdf !== request || remoteCandidate()?.id !== candidate.id) return;
          await chrome.storage.session.set({ [GAP_PREVIEW_KEY]: { candidateId: candidate.id, pdfHash } });
        } catch {
          if (state.pdf === request) announce(t('preview.verifyPdfError'));
        }
      }, { once: true });
    }
  } catch (error) {
    if (state.pdf === request) {
      clearPdf();
      showPdfStatus(t('preview.loadPdfError', { error: error.message }));
    }
  }
}

async function applySession(nextSession, { forceReload = false, follow = false, keepPending = false } = {}) {
  if (!follow && viewerDocumentKey(state.session) !== viewerDocumentKey(nextSession) && tex.hasDirtyBuffer()) {
    state.pendingSession = nextSession || null;
    els.pending.hidden = false;
    return;
  }
  if (!keepPending) {
    state.pendingSession = undefined;
    els.pending.hidden = true;
  }
  const prevNonce = state.session?.revisionNonce;
  const prevId = viewerDocumentKey(state.session);
  const prevVersion = state.session?.viewingVersion;
  const prevCandidate = remoteCandidate()?.id;

  state.session = nextSession || null;
  tex.syncSession(state.session);
  updateToolbarEnabled();
  updatePageBadge();

  const result = state.session?.result;
  const isRegenerating = state.session?.status === 'regenerating';

  els.regenBanner.hidden = !isRegenerating;
  if (isRegenerating) {
    if (typeof state.session.progress === 'number') {
      els.regenProgress.value = state.session.progress;
    }
    els.regenMessage.textContent = state.session.statusMessage || t('preview.regenPdf');
  }

  if (!result) {
    clearPdf();
    document.title = t('preview.docTitle');
    els.title.textContent = t('preview.title');
    els.filename.textContent = t('preview.waitingPdf');
    els.pageBadge.hidden = true;
    els.revisionBar.hidden = true;
    els.restoreInline.hidden = true;
    els.notesDetails.hidden = true;
    els.btnOpenJobPost.hidden = true;
    els.btnOpenJobPost.title = '';
    els.previewStage.replaceChildren();
    const placeholder = document.createElement('p');
    placeholder.className = 'pdf-placeholder';
    placeholder.textContent = t('preview.placeholderCleared');
    els.previewStage.append(placeholder);
    return;
  }

  const version = state.session.viewingVersion || result.activeVersion || 1;
  document.title = t('preview.docTitleLoaded', { filename: result.pdfFilename, version });
  els.title.textContent = `${result.companyName} — ${result.jobTitle}`;
  els.filename.textContent = result.pdfFilename;
  const sourceUrl = safeHttpUrl(result.sourceUrl);
  els.btnOpenJobPost.hidden = !sourceUrl;
  if (sourceUrl) {
    const host = displayUrlHost(sourceUrl);
    els.btnOpenJobPost.title = host ? t('sp.openJobPostHost', { host }) : sourceUrl;
  } else {
    els.btnOpenJobPost.title = '';
  }

  renderRevisions();

  const activeRev = (result.revisions || []).find((r) => r.version === version);
  renderNotes(remoteCandidate() || (activeRev?.changeSummary?.length ? activeRev : result));

  const docChanged =
    forceReload ||
    prevId !== viewerDocumentKey(state.session) ||
    prevVersion !== version ||
    prevCandidate !== remoteCandidate()?.id ||
    prevNonce !== state.session.revisionNonce;

  if (docChanged) {
    renderPdf({ forceReload: prevNonce !== state.session.revisionNonce || forceReload });
  }
}

function installToolbarRovingFallback() {
  if ('focusGroup' in HTMLElement.prototype) return;
  const items = [...els.toolbar.querySelectorAll(':scope > button, :scope > [role="group"] > button')];
  if (items.length === 0) return;

  items.forEach((btn, idx) => {
    btn.tabIndex = idx === 0 ? 0 : -1;
  });

  els.toolbar.addEventListener('focusin', ({ target }) => {
    if (items.includes(target)) {
      items.forEach((b) => {
        b.tabIndex = b === target ? 0 : -1;
      });
    }
  });

  els.toolbar.addEventListener('keydown', (event) => {
    const available = items.filter((item) => !item.hidden);
    const idx = available.indexOf(document.activeElement);
    if (idx === -1) return;

    const rtl = getComputedStyle(els.toolbar).direction === 'rtl';
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + (rtl ? -1 : 1) + available.length) % available.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx + (rtl ? 1 : -1) + available.length) % available.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = available.length - 1;
    else return;

    event.preventDefault();
    available[nextIdx].focus();
  });
}

async function applyCandidate() {
  if (!canApplyCandidate()) return null;
  const session = state.session;
  const local = tex.currentPdf();
  const pending = remoteCandidate();
  state.savingCandidate = true;
  updateToolbarEnabled();
  updatePageBadge();
  try {
    if (local) return await tex.saveBuffer();
    const result = await candidateAction(getBaseUrl(), pending.resumeId, 'apply', {
      candidateId: pending.id, ...(pending.mode === 'manual' && {
        pageTarget: Number(els.candidateTarget.value) || currentPageTarget(),
      }),
    }, AbortSignal.timeout(60_000));
    await publishSavedRevision(session, result.draft, 'apply');
    return result;
  } finally {
    state.savingCandidate = false;
    updateToolbarEnabled();
    updatePageBadge();
  }
}

async function discardCandidate() {
  const session = state.session;
  const pending = remoteCandidate();
  const local = tex.currentPdf();
  if (state.savingCandidate || tex.isMutationPending() || (!pending && !local)) return;
  state.savingCandidate = true;
  updateToolbarEnabled();
  updatePageBadge();
  try {
    if (local) {
      if (!await tex.discardCandidate()) return;
    } else {
      await candidateAction(getBaseUrl(), pending.resumeId, 'discard', { candidateId: pending.id });
    }
    if (pending) {
      const cleared = await updateDisplayedSession(session, (current) => current.result.candidate?.id === pending.id
        ? { result: { ...current.result, candidate: null } } : null);
      // Startup can recover a preview from the server before storage has its ID.
      const current = state.session;
      if (!cleared && sameOwner(current, session) && current.result.candidate?.id === pending.id) {
        await applySession({ ...current, result: { ...current.result, candidate: null } }, { keepPending: true });
      }
    }
    announce(t('preview.discardedPreview'));
    await recordActivity(session, 'discard', { candidateId: pending?.id || local?.candidate?.id });
  } catch (error) {
    announce(error.message);
  } finally {
    state.savingCandidate = false;
    updateToolbarEnabled();
    updatePageBadge();
  }
}

function wireEvents() {
  installToolbarRovingFallback();

  const guardEnabled = (btn) => btn.getAttribute('aria-disabled') !== 'true';

  els.btnPending.addEventListener('click', () => {
    if (state.pendingSession !== undefined) void applySession(state.pendingSession, { follow: true });
  });

  els.btnSaveAs.addEventListener('click', async () => {
    if (!guardEnabled(els.btnSaveAs) || !state.session?.result) return;
    const session = state.session;
    const serverUrl = getBaseUrl();
    let { pdfFilename } = session.result;
    let resource = getSavedPdfUrl();
    let savedVersion;
    try {
      if (tex.currentPdf() || remoteCandidate()) {
        const result = await applyCandidate();
        if (!result?.draft) return;
        savedVersion = result.revision?.version ?? result.draft.activeVersion;
        resource = resumeFilePath(result.draft.resumeId, 'pdf', savedVersion);
        pdfFilename = result.revision?.pdfFilename || result.draft.pdfFilename;
      }
      const downloadId = await savePdfAs(await fetchPdf(serverUrl, resource), pdfFilename);
      const version = savedVersion ?? session.viewingVersion ?? session.result.activeVersion;
      onPdfSaved(downloadId, () => recordActivity(session, 'saveAs', { version }));
      announce(t('preview.openedSaveDialog'));
    } catch (error) {
      announce(savedVersion ? t('preview.savedDownloadAgain', { version: savedVersion }) : error.message);
    }
  });

  const closeMoreMenu = () => {
    try {
      if (els.moreMenu?.matches(':popover-open')) els.moreMenu.hidePopover();
    } catch {
      // ignore on older runtimes
    }
  };

  if (els.moreMenu && els.btnMoreActions) {
    const menuItems = [...els.moreMenu.querySelectorAll('.menu-item')];
    if (!('focusGroup' in HTMLElement.prototype)) {
      els.moreMenu.setAttribute('role', 'menu');
      menuItems.forEach((item) => {
        item.setAttribute('role', 'menuitem');
        item.tabIndex = -1;
      });
      els.moreMenu.addEventListener('keydown', (event) => {
        const idx = menuItems.indexOf(document.activeElement);
        if (event.key === 'Tab') {
          closeMoreMenu();
          return;
        }
        let nextIdx = -1;
        if (event.key === 'ArrowDown') nextIdx = (idx + 1) % menuItems.length;
        else if (event.key === 'ArrowUp') nextIdx = (idx - 1 + menuItems.length) % menuItems.length;
        else if (event.key === 'Home') nextIdx = 0;
        else if (event.key === 'End') nextIdx = menuItems.length - 1;
        else return;
        event.preventDefault();
        menuItems[nextIdx]?.focus();
      });
    }
    els.moreMenu.addEventListener('toggle', (event) => {
      const open = event.newState === 'open';
      els.btnMoreActions.setAttribute('aria-expanded', String(open));
      if (open) menuItems[0]?.focus();
    });
  }

  els.btnOpenTab.addEventListener('click', async () => {
    if (!guardEnabled(els.btnOpenTab) || !state.session?.result) return;
    closeMoreMenu();
    try {
      await chrome.tabs.create({ url: pdfTabUrl({ serverUrl: getBaseUrl(), resource: getSavedPdfUrl(),
        filename: state.session.result.pdfFilename }) });
    } catch (error) {
      announce(error.message);
    }
  });
  els.btnApplyCandidate.addEventListener('click', () => { void applyCandidate().catch((error) => announce(error.message)); });
  els.btnDiscardCandidate.addEventListener('click', () => { void discardCandidate(); });

  els.btnOpenJobPost.addEventListener('click', async () => {
    const url = safeHttpUrl(state.session?.result?.sourceUrl);
    if (!url) return;
    try {
      await chrome.tabs.create({ url });
    } catch (err) {
      announce(t('sp.openJobPostFailedToast', { error: err?.message || t('common.unknownError') }));
    }
  });

  els.btnCopyPath.addEventListener('click', async () => {
    if (!guardEnabled(els.btnCopyPath) || !state.session?.result?.pdfPath) return;
    closeMoreMenu();
    try {
      await navigator.clipboard.writeText(state.session.result.pdfPath);
      announce(t('preview.copiedLocalPath'));
    } catch {
      announce(t('preview.copyFailed'));
    }
  });

  els.btnRestore.addEventListener('click', async () => {
    const session = state.session;
    const result = session?.result;
    const version = session?.viewingVersion;
    const revision = result?.revisions?.find((entry) => entry.version === version);
    if (state.restoring || tex.isMutationPending() || !(result?.folderSlug || result?.resumeId) || result.readOnly ||
        !revision || revision.hasPdf === false || revision.hasTex === false) return;
    state.restoring = true;
    tex.setRestoring(true);
    els.btnRestore.disabled = true;
    try {
      const res = await companionFetch(
        getBaseUrl(), draftRestorePath(result, version),
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const restored = await res.json();
      const published = await updateDisplayedSession(session, (current) => sameBase(current, session) ? {
        result: restored,
        viewingVersion: current.viewingVersion === version ? restored.activeVersion : current.viewingVersion,
        revisionNonce: Date.now(),
      } : null);
      if (published) announce(t('preview.restoredVersion', { version: restored.activeVersion }));
      await recordActivity(session, 'restore', { version: restored.activeVersion, sourceVersion: version });
    } catch (err) {
      if (sameOwner(state.session, session)) announce(t('preview.restoreFailed', { error: err.message }));
    } finally {
      state.restoring = false;
      tex.setRestoring(false);
      els.btnRestore.disabled = false;
    }
  });

  // Live sync whenever the Side Panel generates, regenerates, switches revisions, or changes language
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.settings) {
      const nextLang = normalizeLanguage(changes.settings.newValue?.language);
      setLanguage(nextLang);
      applyI18n();
      void applySession(state.session, { forceReload: false, keepPending: true });
      return;
    }
    if (areaName !== 'session' || !changes.previewSession) return;
    applySession(changes.previewSession.newValue);
  });
}

async function init() {
  await initLanguageFromStorage();
  applyI18n();
  wireEvents();
  const { previewSession } = await chrome.storage.session.get('previewSession');
  const initialSession = previewSession === undefined
    ? (await chrome.storage.local.get('lastPreviewSession')).lastPreviewSession
    : previewSession;
  await applySession(initialSession || null, { forceReload: true });
  if (initialSession?.result?.resumeId) {
    try {
      const { candidate } = await candidateAction(getBaseUrl(), initialSession.result.resumeId, 'read');
      if (viewerDocumentKey(state.session) === viewerDocumentKey(initialSession)) {
        await applySession({ ...state.session, result: { ...state.session.result, candidate } });
      }
    } catch { /* The saved revision remains available. */ }
  }
}

init();

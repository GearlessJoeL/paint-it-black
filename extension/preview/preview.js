import { clearPdfPreviewCache, renderPdfPreview } from '../sidepanel/pdf-preview.js';
import { displayUrlHost, safeHttpUrl } from '../sidepanel/resume-positions.js';
import { draftPdfPath, draftRestorePath } from '../resume-artifacts.js';
import { normalizeServerUrl } from '../settings-store.js';
import { createTexEditor, revisionAssets, viewerDocumentKey } from './tex-editor.js';

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.25;
const ZOOM_STEP = 0.15;

const state = {
  session: null,
  zoom: 1,
  renderAbort: null,
  resizeTimer: null,
  lastWindowWidth: window.innerWidth,
  pendingSession: undefined,
  restoring: false,
};

const els = {
  title: document.getElementById('preview-title'),
  filename: document.getElementById('preview-filename'),
  pageBadge: document.getElementById('preview-page-badge'),
  toolbar: document.getElementById('preview-toolbar'),
  btnZoomOut: document.getElementById('btn-zoom-out'),
  btnZoomFit: document.getElementById('btn-zoom-fit'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  btnSaveAs: document.getElementById('btn-save-as'),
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
  sidebarHint: document.getElementById('sidebar-hint'),
  pending: document.getElementById('viewer-pending'),
  btnPending: document.getElementById('btn-view-pending-job'),
  previewStage: document.getElementById('preview-stage'),
  candidateStatus: document.getElementById('pdf-candidate-status'),
  notesDetails: document.getElementById('notes-details'),
  notesPill: document.getElementById('notes-pill'),
  matchedList: document.getElementById('matched-list'),
  missingList: document.getElementById('missing-list'),
  changesWrap: document.getElementById('changes-wrap'),
  changesList: document.getElementById('changes-list'),
  toolbarStatus: document.getElementById('toolbar-status'),
};

const tex = createTexEditor({
  onViewChange({ expiredUrl, redraw = true } = {}) {
    if (expiredUrl) clearPdfPreviewCache(expiredUrl);
    updateToolbarEnabled();
    updatePageBadge();
    if (redraw) void renderCanvas();
  },
  onCommit: publishSavedRevision,
  onRefresh: refreshArchive,
  announce,
});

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
  return tex.currentPdf()?.url || getSavedPdfUrl();
}

function updateToolbarEnabled() {
  const setEnabled = (button, enabled) => {
    if (enabled) button.removeAttribute('aria-disabled');
    else button.setAttribute('aria-disabled', 'true');
  };
  const hasPreview = Boolean(getCurrentPdfUrl());
  const hasSavedPdf = hasPreview && !tex.currentPdf();
  for (const btn of [els.btnZoomOut, els.btnZoomFit, els.btnZoomIn]) setEnabled(btn, hasPreview);
  for (const btn of [els.btnSaveAs, els.btnOpenTab]) setEnabled(btn, hasSavedPdf);
  const result = state.session?.result;
  const pathVersion = result?.retrievedVersion || result?.activeVersion;
  setEnabled(els.btnCopyPath, hasSavedPdf && result?.pdfPath && (!state.session.viewingVersion ||
    state.session.viewingVersion === pathVersion));
}

function updatePageBadge() {
  const candidate = tex.currentPdf();
  els.candidateStatus.hidden = !candidate;
  els.candidateStatus.textContent = candidate?.stale ? 'Earlier render · unsaved' : 'Unsaved PDF preview';
  const result = state.session?.result;
  const version = state.session?.viewingVersion || result?.activeVersion;
  const revision = result?.revisions?.find((entry) => entry.version === version);
  const pageCount = candidate ? candidate.pageCount : revision?.pageCount ?? result?.pageCount;
  const overfull = candidate ? 0 : revision?.overfullHboxCount ?? result?.overfullHboxCount;
  els.pageBadge.hidden = !getCurrentPdfUrl() || !pageCount;
  els.pageBadge.textContent = `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}${overfull ? ` · ${overfull} Overfull` : ''}`;
  els.pageBadge.className = pageCount === 1 && !overfull ? 'pill pill-success' : 'pill pill-warn';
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
  els.notesPill.textContent = `${matched.length} matched · ${missing.length} gaps`;

  for (const kw of matched.slice(0, 24)) {
    const li = document.createElement('li');
    li.textContent = kw;
    els.matchedList.append(li);
  }
  if (missing.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'None reported';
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

  els.revisionBar.hidden = false;
  for (const rev of revisions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rev-pill';
    btn.textContent = rev.version === activeVersion ? `v${rev.version} (active)` : `v${rev.version}`;
    btn.setAttribute('aria-pressed', String(rev.version === viewingVersion));
    const assets = revisionAssets(result, rev.version);
    btn.disabled = !assets.hasPdf && !assets.hasTex;
    if (btn.disabled) btn.title = 'This revision has no available files.';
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
    els.restoreText.textContent = `Viewing v${viewingVersion} (active is v${activeVersion})`;
    els.btnRestore.textContent = `Use v${viewingVersion} as Active`;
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

async function publishSavedRevision(previous, result) {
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
  announce(`Saved revision v${result.activeVersion}.`);
}

async function refreshArchive(previous) {
  const serverUrl = normalizeServerUrl(previous.serverUrl);
  const resumeId = previous.result.resumeId;
  const response = await fetch(`${serverUrl}/api/resumes/${encodeURIComponent(resumeId)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.draft?.resumeId !== resumeId) {
    throw new Error(response.status < 500 && data?.error || 'Could not reload this resume.');
  }
  const applied = await updateDisplayedSession(previous, (current) => sameBase(current, previous) &&
    current.viewingVersion === previous.viewingVersion ? {
      result: data.draft,
      viewingVersion: data.draft.activeVersion,
      revisionNonce: Date.now(),
    } : null);
  if (!applied) throw new Error('The selected resume changed. Reload the source again.');
}

async function renderCanvas({ forceReload = false } = {}) {
  const result = state.session?.result;
  if (!result) return;

  state.renderAbort?.abort();
  const abortController = new AbortController();
  state.renderAbort = abortController;

  const pdfUrl = getCurrentPdfUrl();
  if (!pdfUrl) {
    const unavailable = document.createElement('p');
    unavailable.className = 'pdf-placeholder';
    unavailable.textContent = 'This revision has no PDF.';
    els.previewStage.replaceChildren(unavailable);
    return;
  }
  els.btnZoomFit.textContent = state.zoom === 1 ? 'Fit' : `${Math.round(state.zoom * 100)}%`;
  els.btnZoomFit.setAttribute('aria-pressed', String(state.zoom === 1));

  // Keep existing rendered pages visible during re-renders (atomic swap avoids flashing);
  // only show placeholder text when the stage has no rendered page yet.
  if (!els.previewStage.querySelector('canvas')) {
    els.previewStage.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'pdf-placeholder';
    loading.textContent = 'Rendering PDF…';
    els.previewStage.append(loading);
  }

  try {
    await renderPdfPreview({
      pdfUrl,
      containerEl: els.previewStage,
      zoom: state.zoom,
      forceReload,
      signal: abortController.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError' || abortController.signal.aborted) return;
    els.previewStage.replaceChildren();
    const errEl = document.createElement('p');
    errEl.className = 'pdf-placeholder';
    errEl.textContent = `Could not render PDF: ${err.message}`;
    els.previewStage.append(errEl);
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
    els.regenMessage.textContent = state.session.statusMessage || 'Regenerating PDF…';
  }
  els.sidebarHint.hidden = isRegenerating;

  if (!result) {
    state.renderAbort?.abort();
    document.title = 'Resume Preview — Paint It Black';
    els.title.textContent = 'Resume Preview';
    els.filename.textContent = 'Waiting for tailored PDF…';
    els.pageBadge.hidden = true;
    els.revisionBar.hidden = true;
    els.restoreInline.hidden = true;
    els.notesDetails.hidden = true;
    els.btnOpenJobPost.hidden = true;
    els.btnOpenJobPost.title = '';
    els.previewStage.replaceChildren();
    const placeholder = document.createElement('p');
    placeholder.className = 'pdf-placeholder';
    placeholder.textContent = 'Session cleared for new job page. Click Generate Resume in the side panel.';
    els.previewStage.append(placeholder);
    return;
  }

  const version = state.session.viewingVersion || result.activeVersion || 1;
  document.title = `${result.pdfFilename} (v${version}) — Resume Preview`;
  els.title.textContent = `${result.companyName} — ${result.jobTitle}`;
  els.filename.textContent = result.pdfFilename;
  const sourceUrl = safeHttpUrl(result.sourceUrl);
  els.btnOpenJobPost.hidden = !sourceUrl;
  if (sourceUrl) {
    const host = displayUrlHost(sourceUrl);
    els.btnOpenJobPost.title = host ? `Open job post (${host})` : sourceUrl;
  } else {
    els.btnOpenJobPost.title = '';
  }

  renderRevisions();

  const activeRev = (result.revisions || []).find((r) => r.version === version);
  renderNotes(activeRev?.changeSummary?.length ? activeRev : result);

  const docChanged =
    forceReload ||
    prevId !== viewerDocumentKey(state.session) ||
    prevVersion !== version ||
    prevNonce !== state.session.revisionNonce;

  if (docChanged) {
    if (prevNonce !== state.session.revisionNonce) {
      clearPdfPreviewCache(getCurrentPdfUrl());
    }
    await renderCanvas({ forceReload: prevNonce !== state.session.revisionNonce || forceReload });
  }
}

function installToolbarRovingFallback() {
  if ('focusGroup' in HTMLElement.prototype) return;
  const items = [...els.toolbar.querySelectorAll('button')];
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

function wireEvents() {
  installToolbarRovingFallback();

  const guardEnabled = (btn) => btn.getAttribute('aria-disabled') !== 'true';

  els.btnPending.addEventListener('click', () => {
    if (state.pendingSession !== undefined) void applySession(state.pendingSession, { follow: true });
  });

  els.btnZoomOut.addEventListener('click', async () => {
    if (!guardEnabled(els.btnZoomOut)) return;
    state.zoom = Math.max(ZOOM_MIN, Number((state.zoom - ZOOM_STEP).toFixed(2)));
    await renderCanvas();
  });

  els.btnZoomFit.addEventListener('click', async () => {
    if (!guardEnabled(els.btnZoomFit)) return;
    state.zoom = 1;
    await renderCanvas();
  });

  els.btnZoomIn.addEventListener('click', async () => {
    if (!guardEnabled(els.btnZoomIn)) return;
    state.zoom = Math.min(ZOOM_MAX, Number((state.zoom + ZOOM_STEP).toFixed(2)));
    await renderCanvas();
  });

  els.btnSaveAs.addEventListener('click', async () => {
    if (!guardEnabled(els.btnSaveAs) || !state.session?.result) return;
    const url = getCurrentPdfUrl();
    const res = await chrome.runtime.sendMessage({
      type: 'SAVE_PDF_AS',
      url,
      filename: state.session.result.pdfFilename,
    });
    announce(res?.ok ? 'Opened Save As dialog' : 'Failed to open Save As dialog');
  });

  els.btnOpenTab.addEventListener('click', async () => {
    if (!guardEnabled(els.btnOpenTab) || !state.session?.result) return;
    const url = new URL(getCurrentPdfUrl());
    url.searchParams.set('inline', '1');
    await chrome.runtime.sendMessage({ type: 'OPEN_PDF_PREVIEW', url: url.href });
  });

  els.btnOpenJobPost.addEventListener('click', async () => {
    const url = safeHttpUrl(state.session?.result?.sourceUrl);
    if (!url) return;
    try {
      await chrome.tabs.create({ url });
    } catch (err) {
      announce(`Could not open job post: ${err?.message || 'Unknown error'}`);
    }
  });

  els.btnCopyPath.addEventListener('click', async () => {
    if (!guardEnabled(els.btnCopyPath) || !state.session?.result?.pdfPath) return;
    try {
      await navigator.clipboard.writeText(state.session.result.pdfPath);
      announce('Copied local PDF path');
    } catch {
      announce('Copy failed');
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
    els.btnRestore.disabled = true;
    try {
      const res = await fetch(
        `${getBaseUrl()}${draftRestorePath(result, version)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const restored = await res.json();
      const published = await updateDisplayedSession(session, (current) => sameBase(current, session) ? {
        result: restored,
        viewingVersion: current.viewingVersion === version ? restored.activeVersion : current.viewingVersion,
        revisionNonce: Date.now(),
      } : null);
      if (published) announce(`Restored version ${restored.activeVersion} as active draft`);
    } catch (err) {
      if (sameOwner(state.session, session)) announce(`Restore failed: ${err.message}`);
    } finally {
      state.restoring = false;
      els.btnRestore.disabled = false;
    }
  });

  // Keyboard zoom shortcuts (Ctrl/Cmd + / - / 0)
  document.addEventListener('keydown', async (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.defaultPrevented || event.isComposing ||
        event.target.closest?.('#tex-pane, input, textarea, [contenteditable]') || !getCurrentPdfUrl()) return;
    if (event.key === '=' || event.key === '+') {
      event.preventDefault();
      state.zoom = Math.min(ZOOM_MAX, Number((state.zoom + ZOOM_STEP).toFixed(2)));
      await renderCanvas();
    } else if (event.key === '-') {
      event.preventDefault();
      state.zoom = Math.max(ZOOM_MIN, Number((state.zoom - ZOOM_STEP).toFixed(2)));
      await renderCanvas();
    } else if (event.key === '0') {
      event.preventDefault();
      state.zoom = 1;
      await renderCanvas();
    }
  });

  // Re-fit only when the actual popup window width changes (avoids scrollbar-induced ResizeObserver loops)
  window.addEventListener('resize', () => {
    if (!state.session?.result) return;
    const widthDelta = Math.abs(window.innerWidth - state.lastWindowWidth);
    if (widthDelta < 8) return;
    state.lastWindowWidth = window.innerWidth;
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(() => {
      renderCanvas({ forceReload: false });
    }, 180);
  });

  // Live sync whenever the Side Panel generates, regenerates, or switches revisions
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'session' || !changes.previewSession) return;
    applySession(changes.previewSession.newValue);
  });
}

async function init() {
  const isMac = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '');
  const mod = isMac ? '⌘' : 'Ctrl+';
  els.btnZoomOut.title = `Zoom out (${mod}-)`;
  els.btnZoomFit.title = `Fit width (${mod}0)`;
  els.btnZoomIn.title = `Zoom in (${mod}=)`;

  wireEvents();
  const { previewSession } = await chrome.storage.session.get('previewSession');
  const initialSession = previewSession === undefined
    ? (await chrome.storage.local.get('lastPreviewSession')).lastPreviewSession
    : previewSession;
  await applySession(initialSession || null, { forceReload: true });
}

init();

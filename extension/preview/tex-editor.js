import { normalizeServerUrl } from '../settings-store.js';

const EXPERIENCE_MESSAGES = {
  applied: 'Saved experience is included in this preview.',
  target_changed: 'The placement changed, so the saved experience was omitted.',
  unavailable: 'The saved experience is unavailable.',
  overflow: 'The saved experience was omitted to avoid layout overflow.',
  compile_failed: 'The saved experience was omitted after a compilation error.',
  disabled: 'Saved experience is excluded from this preview.',
};

export function viewerDocumentKey(session) {
  const result = session?.result;
  if (!result) return '';
  return JSON.stringify([normalizeServerUrl(session.serverUrl), session.ownerWindowId ?? null,
    result.resumeId || result.folderSlug]);
}

export function revisionAssets(result, version) {
  const active = version === (result.activeVersion || 1);
  const revision = result.revisions?.find((entry) => entry.version === version);
  const retrieved = version === result.retrievedVersion;
  const hasPdf = (retrieved ? result.hasPdf : active ? result.activeHasPdf : undefined) ??
    revision?.hasPdf ?? (active ? result.hasPdf : undefined);
  const hasTex = (retrieved ? result.hasTex : active ? result.activeHasTex : undefined) ??
    revision?.hasTex ?? (active ? result.hasTex : undefined);
  return {
    hasPdf: hasPdf !== false,
    hasTex: hasTex ?? Boolean((retrieved ? result.texUrl : active ? result.activeTexUrl || result.texPath : revision?.texUrl) ||
      (result.resumeId && !result.readOnly && (active || revision))),
  };
}

function documentContext(session) {
  const result = session?.result;
  if (!result) return null;
  const activeVersion = result.activeVersion || 1;
  const version = session.viewingVersion || activeVersion;
  const key = viewerDocumentKey(session);
  return {
    session, key, version, active: version === activeVersion,
    bufferKey: JSON.stringify([normalizeServerUrl(session.serverUrl), result.resumeId || result.folderSlug]),
    selector: JSON.stringify([key, version, activeVersion, session.revisionNonce]),
    hasTex: Boolean(result.resumeId && revisionAssets(result, version).hasTex),
    endpoint: result.resumeId ? `${normalizeServerUrl(session.serverUrl)}/api/resumes/${encodeURIComponent(result.resumeId)}/editor` : '',
  };
}

async function request(url, body, signal) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
  const data = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok || !data) {
    const message = response.status < 500 && typeof data?.error === 'string' ? data.error : '';
    throw Object.assign(new Error(message || 'The companion could not complete the TeX request.'), {
      status: response.status, code: data?.code, diagnostics: data?.diagnostics,
    });
  }
  return data;
}

function pdfObjectUrl(base64) {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
}

export function createTexEditor({ onViewChange, onCommit, onRefresh, announce }) {
  const byId = (id) => document.getElementById(id);
  const main = byId('preview-main');
  const toggle = byId('btn-toggle-tex');
  const pane = byId('tex-pane');
  const version = byId('tex-version');
  const copy = byId('btn-copy-tex');
  const row = byId('tex-input-row');
  const gutter = byId('tex-gutter');
  const input = byId('tex-source');
  const status = byId('tex-status');
  const diagnostics = byId('tex-diagnostics');
  const experience = byId('tex-experience');
  const disableExperience = byId('tex-disable-experience');
  const reload = byId('btn-reload-tex');
  const render = byId('btn-render-tex');
  const save = byId('btn-save-tex');
  const editorId = crypto.randomUUID();
  const buffers = new Map();
  const hydrated = new Set();
  let writing = Promise.resolve();
  let context = null;
  let source = null;
  let sourceRequest = null;
  let renderRequest = null;
  let saving = false;
  let reloading = false;
  let conflict = false;
  let candidate = null;
  let lineCount = 1;
  let open = false;

  const storageKey = (key) => `viewerTexBuffer:${key}`;
  const activeBuffer = () => context?.active ? buffers.get(context.bufferKey) : null;
  const isStale = () => conflict || Boolean(source && activeBuffer() && activeBuffer().fingerprint !== source.fingerprint);
  const canEdit = () => Boolean(context?.active && source?.editable && !isStale());
  const renderInput = () => activeBuffer() || (source && { latex: source.latex, version: source.version,
    fingerprint: source.fingerprint, disableExperience: false });

  function sameInput(first, second) {
    return Boolean(first && second && first.latex === second.latex && first.version === second.version &&
      first.fingerprint === second.fingerprint && first.disableExperience === second.disableExperience);
  }

  function setStatus(message = '', error = false) {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function store(key, buffer) {
    hydrated.add(key);
    if (buffer) buffers.set(key, buffer);
    else buffers.delete(key);
    const name = storageKey(key);
    writing = writing.then(() => buffer ? chrome.storage.session.set({ [name]: buffer }) : chrome.storage.session.remove(name))
      .catch(() => announce('Could not store unsaved TeX for later. Keep this viewer open to retain your edits.'));
    return writing;
  }

  async function hydrate(key) {
    if (hydrated.has(key)) return;
    try {
      const name = storageKey(key);
      const value = (await chrome.storage.session.get(name))[name];
      if (hydrated.has(key)) return;
      hydrated.add(key);
      if (typeof value?.latex === 'string' && typeof value.fingerprint === 'string' &&
          Number.isSafeInteger(value.version)) buffers.set(key, value);
    } catch {
      announce('Could not load unsaved TeX for this resume.');
    }
  }

  function updateLines() {
    const count = input.value.split('\n').length;
    if (lineCount !== count) {
      gutter.textContent = Array.from({ length: count }, (_, index) => index + 1).join('\n');
      lineCount = count;
    }
    gutter.scrollTop = input.scrollTop;
  }

  function paint() {
    const dirty = activeBuffer();
    const available = Boolean(context);
    toggle.hidden = !available;
    pane.hidden = !open || !available;
    toggle.setAttribute('aria-expanded', String(!pane.hidden));
    main.toggleAttribute('data-tex-open', !pane.hidden);
    row.hidden = !source && !dirty;
    const value = dirty?.latex ?? source?.latex ?? '';
    if (input.value !== value) input.value = value;
    updateLines();

    const editable = canEdit();
    input.readOnly = !editable || saving || reloading;
    const versionLabel = dirty && isStale() ? dirty.version : context?.version;
    version.textContent = versionLabel ? `v${versionLabel}${editable ? dirty ? ' · Unsaved' : '' : ' · Read only'}` : '';
    version.hidden = !version.textContent;
    copy.disabled = row.hidden;
    copy.textContent = dirty && isStale() ? 'Copy edits' : 'Copy TeX';
    experience.hidden = !context?.active || !source?.hasExperience;
    disableExperience.checked = Boolean(dirty?.disableExperience);
    disableExperience.disabled = !editable || saving || reloading;
    reload.hidden = !context?.active || !context.hasTex || (!isStale() && (source || sourceRequest));
    reload.disabled = saving || reloading || Boolean(sourceRequest);
    const blocked = !editable || Boolean(sourceRequest || saving || reloading) ||
      context.session.status === 'regenerating';
    const showActions = context?.hasTex && context.active && (!source || source.editable || isStale());
    render.hidden = !showActions;
    save.hidden = !showActions;
    render.disabled = blocked;
    save.disabled = blocked || Boolean(renderRequest) || !candidate?.canSave || !sameInput(candidate.buffer, renderInput());
  }

  function setCandidate(next) {
    if (candidate === next) return;
    const expiredUrl = candidate?.url;
    candidate = next;
    if (expiredUrl) URL.revokeObjectURL(expiredUrl);
    onViewChange({ expiredUrl });
  }

  function setDiagnostics(entries = []) {
    diagnostics.replaceChildren();
    for (const diagnostic of (Array.isArray(entries) ? entries.slice(0, 12) : [])) {
      if (typeof diagnostic?.message !== 'string') continue;
      const item = document.createElement('li');
      if (Number.isSafeInteger(diagnostic.line) && diagnostic.line > 0) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = `Line ${diagnostic.line} · ${diagnostic.message}`;
        button.addEventListener('click', () => {
          const lines = input.value.split('\n');
          const index = Math.min(diagnostic.line, lines.length) - 1;
          const start = lines.slice(0, index).reduce((total, line) => total + line.length + 1, 0);
          input.focus();
          input.setSelectionRange(start, start + lines[index].length);
          input.scrollTop = index * parseFloat(getComputedStyle(input).lineHeight);
        });
        item.append(button);
      } else {
        item.textContent = diagnostic.message;
      }
      diagnostics.append(item);
    }
    diagnostics.hidden = !diagnostics.childElementCount;
  }

  async function load({ focus = false } = {}) {
    if (!open || !context) return;
    if (!context.hasTex) {
      setStatus('TeX source is unavailable for this revision.');
      return;
    }
    sourceRequest?.abort();
    const original = context;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    sourceRequest = controller;
    conflict = false;
    source = null;
    paint();
    setStatus('Loading TeX…');
    setDiagnostics();
    try {
      await hydrate(original.bufferKey);
      signal.throwIfAborted();
      const result = await request(original.endpoint, original.active ? {} : { version: original.version }, signal);
      if (sourceRequest !== controller) return;
      if (typeof result.latex !== 'string' || !Number.isSafeInteger(result.version) ||
          (result.editable && typeof result.fingerprint !== 'string')) {
        throw new Error('The companion returned invalid TeX source.');
      }
      if (result.version !== original.version) {
        conflict = true;
      } else {
        source = { ...result, latex: result.latex.replace(/\r\n?/g, '\n') };
      }
      if (isStale()) setStatus('The active source changed. Copy your edits or reload the current source.', true);
      else setStatus(source.editable ? activeBuffer() ? 'Unsaved TeX changes.' : '' : source.reason || 'This source is read-only.');
    } catch (error) {
      if (controller.signal.aborted) return;
      conflict = error.code === 'RESUME_VERSION_CONFLICT';
      const message = error.status === 404 ? 'Could not open TeX. Reload the resume or update the companion.' : error.message;
      setStatus(message, true);
    } finally {
      if (sourceRequest === controller) {
        sourceRequest = null;
        paint();
        if (focus && !row.hidden && !pane.hidden) input.focus();
      }
    }
  }

  function syncSession(session) {
    const next = documentContext(session);
    if (context?.selector === next?.selector) {
      context = next;
      paint();
      return;
    }
    sourceRequest?.abort();
    renderRequest?.abort();
    sourceRequest = renderRequest = null;
    source = null;
    conflict = false;
    context = next;
    setCandidate(null);
    setStatus();
    setDiagnostics();
    paint();
    if (next) void hydrate(next.bufferKey).then(() => { if (context?.key === next.key) paint(); });
    if (open) void load();
  }

  function updateBuffer() {
    if (!canEdit() || saving) return;
    const dirty = input.value !== source.latex || disableExperience.checked;
    const buffer = dirty ? {
      latex: input.value, version: source.version, fingerprint: source.fingerprint,
      disableExperience: disableExperience.checked,
    } : null;
    renderRequest?.abort();
    renderRequest = null;
    void store(context.bufferKey, buffer);
    setStatus(dirty ? 'Unsaved TeX changes.' : '');
    setDiagnostics();
    paint();
    onViewChange({ redraw: false });
  }

  async function renderBuffer() {
    if (render.disabled) return;
    input.focus({ preventScroll: true });
    const original = context;
    const buffer = renderInput();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    renderRequest?.abort();
    renderRequest = controller;
    setStatus('Rendering PDF…');
    setDiagnostics();
    paint();
    try {
      const result = await request(`${original.endpoint}/render`, { ...buffer, editorId }, signal);
      if (renderRequest !== controller || context?.selector !== original.selector || !sameInput(buffer, renderInput())) return;
      if (typeof result.pdfBase64 !== 'string' || !result.pdfBase64) throw new Error('The companion did not return a PDF.');
      setCandidate({ url: pdfObjectUrl(result.pdfBase64), renderId: result.renderId, pageCount: result.pageCount,
        canSave: result.canSave === true && typeof result.renderId === 'string', buffer });
      setDiagnostics(result.diagnostics);
      const layoutWarning = result.aiTargetsLost ? 'This layout has fewer sections available for AI editing.' : '';
      setStatus([candidate.canSave ? 'PDF ready to review.' : 'PDF is available for review only.',
        EXPERIENCE_MESSAGES[result.experienceStatus], layoutWarning].filter(Boolean).join(' '));
    } catch (error) {
      if (controller.signal.aborted) return;
      conflict = error.code === 'RESUME_VERSION_CONFLICT';
      setStatus(conflict ? 'The active source changed. Copy your edits or reload the current source.' : error.message, true);
      setDiagnostics(error.diagnostics);
      onViewChange({ redraw: false });
    } finally {
      if (renderRequest === controller) {
        renderRequest = null;
        paint();
      }
    }
  }

  async function saveBuffer() {
    if (save.disabled) return;
    const original = context;
    const selected = candidate;
    saving = true;
    setStatus('Saving new revision…');
    paint();
    try {
      const result = await request(`${original.endpoint}/save`, { renderId: selected.renderId, editorId }, AbortSignal.timeout(60_000));
      if (result.resumeId !== original.session.result.resumeId || !Number.isSafeInteger(result.activeVersion)) {
        throw new Error('The companion did not return the saved revision.');
      }
      if (sameInput(buffers.get(original.bufferKey), selected.buffer)) await store(original.bufferKey, null);
      if (candidate === selected) setCandidate(null);
      if (context?.key === original.key) setStatus(`Saved revision v${result.activeVersion}.`);
      try {
        await onCommit(original.session, result);
      } catch {
        announce(`Saved revision v${result.activeVersion}. Reopen the resume to refresh the viewer.`);
      }
    } catch (error) {
      if (context?.selector !== original.selector) return;
      conflict = error.code === 'RESUME_VERSION_CONFLICT';
      const expired = error.status === 410 || error.code === 'RENDER_EXPIRED' || error.code === 'RENDER_STALE';
      if (conflict || expired) selected.canSave = false;
      setStatus(conflict ? 'The active source changed. Copy your edits or reload the current source.' :
        expired ? 'This preview can no longer be saved. Render PDF again.' : error.message, true);
      setDiagnostics(error.diagnostics);
      onViewChange({ redraw: false });
    } finally {
      saving = false;
      paint();
    }
  }

  async function reloadSource() {
    if (reload.disabled || !context) return;
    const original = context;
    if (activeBuffer() && !window.confirm('Discard your unsaved TeX edits and reload the current source?')) return;
    reloading = true;
    paint();
    try {
      await onRefresh(original.session);
      if (context?.key !== original.key) return;
      await store(original.bufferKey, null);
      setCandidate(null);
      await load({ focus: true });
    } catch (error) {
      if (context?.key === original.key) setStatus(error.message, true);
    } finally {
      reloading = false;
      paint();
    }
  }

  toggle.addEventListener('click', () => {
    open = pane.hidden;
    paint();
    onViewChange();
    if (!open) return;
    if (source || activeBuffer()) input.focus();
    if (!source) void load({ focus: true });
  });
  input.addEventListener('input', updateBuffer);
  input.addEventListener('scroll', () => { gutter.scrollTop = input.scrollTop; });
  disableExperience.addEventListener('change', updateBuffer);
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      announce('Copied TeX.');
    } catch {
      announce('Could not copy TeX. Select and copy the source manually.');
    }
  });
  reload.addEventListener('click', reloadSource);
  render.addEventListener('click', renderBuffer);
  save.addEventListener('click', saveBuffer);
  pane.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing || event.repeat) return;
    const action = event.key === 'Enter' ? render : event.key.toLowerCase() === 's' ? save : null;
    if (!action || action.hidden) return;
    event.preventDefault();
    if (!action.disabled) action.click();
  });
  window.addEventListener('beforeunload', (event) => {
    if (!buffers.size) return;
    event.preventDefault();
    event.returnValue = '';
  });

  return {
    syncSession,
    hasDirtyBuffer: () => Boolean(context && buffers.has(context.bufferKey)),
    currentPdf: () => candidate && { ...candidate, stale: isStale() || !sameInput(candidate.buffer, renderInput()) },
    isMutationPending: () => saving,
  };
}

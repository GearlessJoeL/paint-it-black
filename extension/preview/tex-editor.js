import { normalizeServerUrl } from '../settings-store.js';
import { companionFetch } from '../companion-client.js';
import { RESUME_TEMPLATES, applyResumeTemplate, resumeTemplateId } from '../shared/resume-templates.js';
import { getTexSuggestions, highlightTexLines, lintTexSource } from './tex-intelligence.js';
import { onLanguageChange, t, translateTemplateDescription } from '../shared/i18n.js';

const EXPERIENCE_MESSAGE_KEYS = {
  applied: 'tex.expApplied',
  target_changed: 'tex.expTargetChanged',
  unavailable: 'tex.expUnavailable',
  overflow: 'tex.expOverflow',
  compile_failed: 'tex.expCompileFailed',
  disabled: 'tex.expDisabled',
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
    bufferKey: JSON.stringify([normalizeServerUrl(session.serverUrl), result.resumeId || result.folderSlug, version]),
    selector: JSON.stringify([key, version, activeVersion, session.revisionNonce]),
    hasTex: Boolean(result.resumeId && revisionAssets(result, version).hasTex),
    endpoint: result.resumeId ? `${normalizeServerUrl(session.serverUrl)}/api/resumes/${encodeURIComponent(result.resumeId)}/editor` : '',
  };
}

async function request(url, body, signal) {
  const response = await companionFetch(new URL(url).origin, url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
  const data = await response.json().catch(() => null);
  signal.throwIfAborted();
  if (!response.ok || !data) {
    const message = response.status < 500 && typeof data?.error === 'string' ? data.error : '';
    throw Object.assign(new Error(message || t('tex.requestFailed')), {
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

export function createTexEditor({ onViewChange, onLayoutChange, onCommit, onRefresh, onDiscard, pageTargetForSave, announce }) {
  const byId = (id) => document.getElementById(id);
  const main = byId('preview-main');
  const toggle = byId('btn-toggle-tex');
  const pane = byId('tex-pane');
  const splitter = byId('tex-splitter');
  const version = byId('tex-version');
  const copy = byId('btn-copy-tex');
  const templateField = byId('tex-template-field');
  const template = byId('tex-template');
  const styles = byId('tex-rendercv-templates');
  const templateButton = byId('btn-template-picker');
  const templateLabel = byId('template-picker-label');
  const templatePopover = byId('template-picker-popover');
  const templateGrid = byId('template-picker-grid');
  const templateCards = [];
  const templateOptions = [];
  const originalCard = templatePopover?.querySelector?.('[data-template-id="original"]');
  if (originalCard) templateCards.push({ id: 'original', el: originalCard });
  for (const { id, name, description } of RESUME_TEMPLATES) {
    const localizedDesc = translateTemplateDescription(id, description);
    const option = new Option(name, id);
    option.title = localizedDesc;
    styles.append(option);
    templateOptions.push({ id, description, option });
    if (templateGrid) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'template-option';
      card.title = localizedDesc;
      card.setAttribute('data-template-id', id);
      card.setAttribute('aria-pressed', 'false');
      const img = document.createElement('img');
      img.alt = '';
      img.src = `../shared/template-previews/${id}.png`;
      const caption = document.createElement('span');
      caption.textContent = name;
      card.append(img, caption);
      templateGrid.append(card);
      templateCards.push({ id, description, el: card });
    }
  }
  const row = byId('tex-input-row');
  const gutter = byId('tex-gutter');
  const stack = byId('tex-editor-stack');
  const highlight = byId('tex-highlight');
  const input = byId('tex-source');
  const suggest = byId('tex-suggest');
  const status = byId('tex-status');
  const diagnostics = byId('tex-diagnostics');
  const experience = byId('tex-experience');
  const includeExperience = byId('tex-disable-experience');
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
  let restoring = false;
  let conflict = false;
  let candidate = null;
  let open = false;
  let paneOpen = false;
  let statusText = '';
  let statusError = false;
  let layoutToken = 0;
  let splitPercent = 48;
  let activePointerId = null;
  let compilerDiagnostics = [];
  let lintDiagnostics = [];
  let suggestState = null;
  let lintTimer = null;
  let cachedCharWidth = 0;
  let cachedFont = '';

  const storageKey = (key) => `viewerTexBuffer:${key}`;
  const activeBuffer = () => context ? buffers.get(context.bufferKey) : null;
  const isStale = () => conflict || Boolean(source && activeBuffer() && activeBuffer().fingerprint !== source.fingerprint);
  const canEdit = () => Boolean(context && !context.session.result.readOnly && source?.editable && !isStale());
  const renderInput = () => activeBuffer() || (source && { latex: source.latex, version: source.version,
    fingerprint: source.fingerprint, disableExperience: true });

  function sameInput(first, second) {
    return Boolean(first && second && first.latex === second.latex && first.version === second.version &&
      first.fingerprint === second.fingerprint && first.disableExperience === second.disableExperience);
  }

  function setStatus(message = '', error = false) {
    statusText = message;
    statusError = Boolean(message && error);
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function store(key, buffer) {
    hydrated.add(key);
    if (buffer) buffers.set(key, buffer);
    else buffers.delete(key);
    const name = storageKey(key);
    writing = writing.then(() => buffer ? chrome.storage.session.set({ [name]: buffer }) : chrome.storage.session.remove(name))
      .catch(() => announce(t('tex.storeUnsavedError')));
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
      announce(t('tex.loadUnsavedError'));
    }
  }

  function syncScroll() {
    gutter.scrollTop = input.scrollTop;
    highlight.scrollTop = input.scrollTop;
    highlight.scrollLeft = input.scrollLeft;
  }

  function buildLineSeverities() {
    const severities = new Map();
    for (const entry of lintDiagnostics) {
      if (Number.isSafeInteger(entry?.line) && entry.line > 0) {
        const next = entry.severity === 'error' ? 'error' : 'warning';
        if (severities.get(entry.line) !== 'error') {
          severities.set(entry.line, next);
        }
      }
    }
    for (const entry of compilerDiagnostics) {
      if (Number.isSafeInteger(entry?.line) && entry.line > 0) {
        const next = entry.severity === 'warning' ? 'warning' : 'error';
        if (severities.get(entry.line) !== 'error' || next === 'error') {
          severities.set(entry.line, next);
        }
      }
    }
    return severities;
  }

  function renderHighlights() {
    if (row.hidden) {
      highlight.textContent = '';
      gutter.textContent = '1';
      return;
    }
    const lineSeverities = buildLineSeverities();
    highlight.innerHTML = highlightTexLines(input.value, lineSeverities);

    const count = input.value.split('\n').length;
    const gutterLines = [];
    for (let line = 1; line <= count; line += 1) {
      const severity = lineSeverities.get(line);
      const attr = severity ? ` data-severity="${severity}"` : '';
      gutterLines.push(`<span class="tex-gutter-line"${attr}>${line}</span>`);
    }
    gutter.innerHTML = gutterLines.join('\n');
    syncScroll();
  }

  function renderDiagnosticsList() {
    diagnostics.replaceChildren();
    const combined = [];
    const seen = new Set();
    for (const entry of compilerDiagnostics) {
      if (typeof entry?.message !== 'string') continue;
      const severity = entry.severity === 'warning' ? 'warning' : 'error';
      const key = `${entry.line || 0}:${severity}:${entry.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({ ...entry, severity });
    }
    for (const entry of lintDiagnostics) {
      if (typeof entry?.message !== 'string') continue;
      const severity = entry.severity === 'error' ? 'error' : 'warning';
      const key = `${entry.line || 0}:${severity}:${entry.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({ ...entry, severity });
    }

    for (const diagnostic of combined.slice(0, 12)) {
      const item = document.createElement('li');
      item.dataset.severity = diagnostic.severity;
      if (Number.isSafeInteger(diagnostic.line) && diagnostic.line > 0) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = t('tex.lineDiagnostic', { line: diagnostic.line, message: diagnostic.message });
        button.addEventListener('click', () => {
          const lines = input.value.split('\n');
          const index = Math.min(diagnostic.line, lines.length) - 1;
          const lineStart = lines.slice(0, index).reduce((total, line) => total + line.length + 1, 0);
          const colOffset = Number.isSafeInteger(diagnostic.column) && diagnostic.column > 0
            ? Math.min(diagnostic.column - 1, lines[index].length)
            : 0;
          input.focus();
          if (colOffset > 0) {
            input.setSelectionRange(lineStart + colOffset, lineStart + lines[index].length);
          } else {
            input.setSelectionRange(lineStart, lineStart + lines[index].length);
          }
          input.scrollTop = Math.max(0, index * parseFloat(getComputedStyle(input).lineHeight) - 32);
          syncScroll();
        });
        item.append(button);
      } else {
        item.textContent = diagnostic.message;
      }
      diagnostics.append(item);
    }
    diagnostics.hidden = !diagnostics.childElementCount;
  }

  function refreshLintAndHighlight() {
    clearTimeout(lintTimer);
    lintTimer = null;
    lintDiagnostics = row.hidden ? [] : lintTexSource(input.value);
    renderHighlights();
    renderDiagnosticsList();
  }

  function scheduleLint() {
    renderHighlights();
    clearTimeout(lintTimer);
    lintTimer = setTimeout(() => {
      lintTimer = null;
      refreshLintAndHighlight();
    }, 100);
  }

  function getCharWidth() {
    const style = getComputedStyle(input);
    const fontKey = style.font || `${style.fontSize} ${style.fontFamily}`;
    if (cachedCharWidth && cachedFont === fontKey) return cachedCharWidth;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.font = fontKey;
      const measured = ctx.measureText('M').width;
      if (measured > 0) {
        cachedCharWidth = measured;
        cachedFont = fontKey;
        return cachedCharWidth;
      }
    }
    return 7.2;
  }

  function hideSuggestions() {
    suggestState = null;
    suggest.hidden = true;
    suggest.replaceChildren();
    input.removeAttribute('aria-activedescendant');
  }

  function positionSuggestions(caretIndex) {
    const before = input.value.slice(0, caretIndex);
    const linesBefore = before.split('\n');
    const lineIndex = linesBefore.length - 1;
    const rawColText = linesBefore[lineIndex];
    let expandedCol = 0;
    for (const ch of rawColText) {
      expandedCol += ch === '\t' ? 2 - (expandedCol % 2) : 1;
    }

    const style = getComputedStyle(input);
    const paddingTop = parseFloat(style.paddingTop) || 9;
    const paddingLeft = parseFloat(style.paddingLeft) || 10;
    const parsedLineHeight = parseFloat(style.lineHeight);
    const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : (parseFloat(style.fontSize) || 12) * 1.55;
    const charWidth = getCharWidth();

    const caretBottom = paddingTop + (lineIndex + 1) * lineHeight - input.scrollTop;
    const caretX = paddingLeft + expandedCol * charWidth - input.scrollLeft;

    const popupWidth = suggest.offsetWidth || 240;
    const popupHeight = suggest.offsetHeight || 180;
    const maxLeft = Math.max(4, stack.clientWidth - popupWidth - 4);
    const left = Math.min(maxLeft, Math.max(4, Math.round(caretX)));

    let top = Math.round(caretBottom + 2);
    if (top + popupHeight > stack.clientHeight - 4) {
      const aboveTop = Math.round(caretBottom - lineHeight - popupHeight - 2);
      if (aboveTop >= 4) {
        top = aboveTop;
      } else {
        top = Math.max(4, stack.clientHeight - popupHeight - 4);
      }
    }

    suggest.style.left = `${left}px`;
    suggest.style.top = `${Math.max(4, top)}px`;
  }

  function renderSuggestOptions() {
    if (!suggestState) return;
    suggest.replaceChildren();
    suggestState.items.forEach((item, index) => {
      const li = document.createElement('li');
      li.className = 'tex-suggest-item';
      li.id = `tex-suggest-opt-${index}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(index === suggestState.activeIndex));
      li.dataset.index = String(index);

      const label = document.createElement('span');
      label.className = 'tex-suggest-label';
      label.textContent = item.label;

      const detail = document.createElement('span');
      detail.className = 'tex-suggest-detail';
      detail.textContent = item.detail;

      li.append(label, detail);
      suggest.append(li);
    });

    const activeId = `tex-suggest-opt-${suggestState.activeIndex}`;
    input.setAttribute('aria-activedescendant', activeId);
    const activeEl = suggest.children[suggestState.activeIndex];
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }

  function updateSuggestions({ explicit = false } = {}) {
    if (input.readOnly || pane.hidden || row.hidden || input.selectionStart !== input.selectionEnd) {
      hideSuggestions();
      return;
    }
    const result = getTexSuggestions(input.value, input.selectionStart, { explicit });
    if (!result || result.items.length === 0) {
      hideSuggestions();
      return;
    }
    suggestState = { ...result, activeIndex: 0 };
    suggest.hidden = false;
    renderSuggestOptions();
    positionSuggestions(input.selectionStart);
  }

  function applySuggestion(index) {
    const current = suggestState;
    const item = current?.items?.[index];
    if (!current || !item || input.readOnly) {
      hideSuggestions();
      return;
    }
    input.focus();
    input.setRangeText(item.insertText, current.replaceStart, current.replaceEnd, 'end');
    const nextPos = current.replaceStart + item.cursorOffset;
    input.setSelectionRange(nextPos, nextPos);
    hideSuggestions();
    updateBuffer();
    refreshLintAndHighlight();
  }

  async function waitForTransitions(el, maxMs = 240) {
    if (!el || typeof el.getAnimations !== 'function') return;
    const animations = el.getAnimations();
    if (!animations.length) return;
    await Promise.race([
      Promise.allSettled(animations.map((animation) => animation.finished)),
      new Promise((resolve) => setTimeout(resolve, maxMs)),
    ]);
  }

  function applySplit(nextPercent) {
    splitPercent = Math.min(72, Math.max(28, Math.round(nextPercent)));
    main.style.setProperty('--tex-split', `${splitPercent}fr`);
    main.style.setProperty('--pdf-split', `${100 - splitPercent}fr`);
    splitter?.setAttribute('aria-valuenow', String(splitPercent));
  }

  async function setOpenState(nextOpen, { animate = true } = {}) {
    open = Boolean(nextOpen);
    const token = ++layoutToken;
    const available = Boolean(context);
    toggle.setAttribute('aria-checked', String(open && available));

    if (open && available) {
      if (animate && onLayoutChange) {
        await onLayoutChange(true);
      }
      if (token !== layoutToken || !open || !context) return;
      paneOpen = true;
      paint();
      onViewChange();
      if (source || activeBuffer()) input.focus();
      if (!source && !sourceRequest) void load({ focus: true });
      return;
    }

    paneOpen = false;
    paint();
    onViewChange({ redraw: false });
    if (animate) {
      await waitForTransitions(pane, 240);
    }
    if (token !== layoutToken) return;
    if (onLayoutChange) {
      await onLayoutChange(false);
    }
  }

  function paint({ deferLint = false } = {}) {
    const dirty = activeBuffer();
    const available = Boolean(context);
    const shown = paneOpen && available;
    toggle.hidden = !available;
    toggle.setAttribute('aria-checked', String(open && available));
    pane.hidden = !shown;
    if (splitter) splitter.hidden = !shown;
    main.toggleAttribute('data-tex-open', shown);
    row.hidden = !source && !dirty;
    const value = dirty?.latex ?? source?.latex ?? '';
    if (input.value !== value) input.value = value;

    const editable = canEdit();
    input.readOnly = !editable || saving || reloading || restoring;
    if (input.readOnly || pane.hidden || row.hidden) {
      hideSuggestions();
    }
    if (!deferLint) {
      refreshLintAndHighlight();
    }
    const versionLabel = dirty && isStale() ? dirty.version : context?.version;
    version.textContent = versionLabel ? `v${versionLabel}${editable ? dirty ? t('tex.unsavedTag') : '' : t('tex.readOnlyTag')}` : '';
    version.hidden = !version.textContent;
    copy.disabled = row.hidden;
    const copyLabel = dirty && isStale() ? t('preview.copyEdits') : t('preview.copyTex');
    copy.title = copyLabel;
    copy.setAttribute('aria-label', copyLabel);
    experience.hidden = !source?.hasExperience || !editable;
    includeExperience.checked = dirty?.disableExperience === false;
    includeExperience.disabled = input.readOnly;
    reload.hidden = !context?.hasTex || (!isStale() && (source || sourceRequest));
    reload.disabled = saving || reloading || restoring || Boolean(sourceRequest);
    const blocked = input.readOnly || Boolean(sourceRequest) || context.session.status === 'regenerating';
    const currentTemplateId = resumeTemplateId(value);
    const currentTemplate = RESUME_TEMPLATES.find(({ id }) => id === currentTemplateId);
    const canShowTemplate = Boolean(context?.hasTex && (!source || source.editable || isStale()));
    templateField.hidden = row.hidden;
    template.disabled = blocked || Boolean(renderRequest);
    template.value = currentTemplateId;
    template.title = currentTemplate
      ? translateTemplateDescription(currentTemplate.id, currentTemplate.description)
      : t('tex.originalFormattingTitle');
    if (templateButton) {
      templateButton.hidden = !canShowTemplate;
      if (template.disabled) templateButton.setAttribute('aria-disabled', 'true');
      else templateButton.removeAttribute('aria-disabled');
      templateButton.toggleAttribute('data-styled', Boolean(currentTemplate));
      const buttonLabel = currentTemplate
        ? t('preview.resumeTemplateNamed', { name: currentTemplate.name })
        : t('preview.switchTemplate');
      templateButton.title = buttonLabel;
      templateButton.setAttribute('aria-label', buttonLabel);
    }
    if (templateLabel) {
      templateLabel.textContent = renderRequest ? t('tex.rendering') : (currentTemplate?.name || t('preview.templates'));
    }
    for (const entry of templateCards) {
      entry.el.disabled = template.disabled;
      entry.el.setAttribute('aria-pressed', String(entry.id === currentTemplateId));
    }
    const showActions = context?.hasTex && (!source || source.editable || isStale());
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
    compilerDiagnostics = Array.isArray(entries) ? entries.slice(0, 12) : [];
    renderHighlights();
    renderDiagnosticsList();
  }

  async function load({ focus = false } = {}) {
    if (!context) return;
    if (!context.hasTex) {
      if (open) setStatus(t('tex.sourceUnavailable'));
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
    setStatus(t('tex.loadingTex'));
    setDiagnostics();
    try {
      await hydrate(original.bufferKey);
      signal.throwIfAborted();
      const result = await request(original.endpoint, original.active ? {} : { version: original.version }, signal);
      if (sourceRequest !== controller) return;
      if (typeof result.latex !== 'string' || !Number.isSafeInteger(result.version) ||
          (result.editable && typeof result.fingerprint !== 'string')) {
        throw new Error(t('tex.invalidSource'));
      }
      if (result.version !== original.version) {
        conflict = true;
      } else {
        source = { ...result, latex: result.latex.replace(/\r\n?/g, '\n') };
      }
      if (isStale()) setStatus(t('tex.sourceChangedStale'), true);
      else setStatus(source.editable ? activeBuffer() ? t('tex.unsavedChanges') : '' : source.reason || t('tex.readOnlySource'));
    } catch (error) {
      if (controller.signal.aborted) return;
      conflict = error.code === 'RESUME_VERSION_CONFLICT';
      const message = error.status === 404 ? t('tex.openTexError') : error.message;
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
    clearTimeout(lintTimer);
    lintTimer = null;
    compilerDiagnostics = [];
    lintDiagnostics = [];
    hideSuggestions();
    setCandidate(null);
    setStatus();
    setDiagnostics();
    if (!next && (open || paneOpen)) {
      void setOpenState(false, { animate: false });
    } else {
      paint();
    }
    if (next) {
      void hydrate(next.bufferKey).then(() => { if (context?.key === next.key) paint(); });
      if (next.hasTex) void load();
    }
  }

  function updateBuffer({ templateChange = false, experienceChange = false } = {}) {
    if (!canEdit() || saving) return;
    const previous = activeBuffer();
    // Preserve a bullet already in the published PDF for a pure style switch.
    // A hand edit must not silently opt the user into replaying library text.
    const preservePublished = templateChange && source.hasExperience && input.value !== source.latex &&
      (!previous || previous.preservePublished === true);
    const include = preservePublished || (includeExperience.checked && (experienceChange || !previous?.preservePublished));
    const dirty = input.value !== source.latex || include;
    const buffer = dirty ? {
      latex: input.value, version: source.version, fingerprint: source.fingerprint,
      disableExperience: !include, ...(preservePublished ? { preservePublished: true } : {}),
    } : null;
    renderRequest?.abort();
    renderRequest = null;
    void store(context.bufferKey, buffer);
    compilerDiagnostics = [];
    setStatus(dirty ? t('tex.unsavedChanges') : '');
    paint({ deferLint: true });
    scheduleLint();
    onViewChange({ redraw: false });
  }

  function switchTemplate(id) {
    const previous = input.value;
    const next = applyResumeTemplate(previous, id);
    // Keep the caret or selection in the unchanged document body.
    let start = 0;
    while (start < previous.length && previous[start] === next[start]) start++;
    let end = previous.length;
    let nextEnd = next.length;
    while (end > start && nextEnd > start && previous[end - 1] === next[nextEnd - 1]) {
      end--;
      nextEnd--;
    }
    input.setRangeText(next.slice(start, nextEnd), start, end, 'preserve');
    updateBuffer({ templateChange: true });
  }

  async function renderBuffer(templateId) {
    if (render.disabled || (templateId && template.disabled)) return;
    if (!templateId) input.focus({ preventScroll: true });
    const original = context;
    const staged = original.session.result.candidate;
    const replacing = candidate?.candidate?.id || staged?.id;
    if (staged && replacing === staged.id && candidate?.candidate?.id !== staged.id &&
        !window.confirm(t('tex.confirmReplacePending'))) {
      paint();
      return;
    }
    if (templateId) {
      try {
        switchTemplate(templateId);
        if (original.active && !activeBuffer() && candidate) {
          // Going back to the saved layout without edits needs no new revision.
          await (onDiscard || discardCandidate)();
          if (!candidate && context?.selector === original.selector) setStatus(t('tex.usingSavedLayout'));
          return;
        }
      } catch (error) {
        paint();
        setStatus(error.message, true);
        return;
      }
    }
    const buffer = renderInput();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    renderRequest?.abort();
    renderRequest = controller;
    setStatus(t('tex.renderingPdf'));
    setDiagnostics();
    paint();
    onViewChange({ redraw: false });
    try {
      const result = await request(`${original.endpoint}/render`, {
        ...buffer, editorId, replacesId: replacing, pageTarget: original.session.result.pageTarget ?? 1,
      }, signal);
      if (renderRequest !== controller || context?.selector !== original.selector || !sameInput(buffer, renderInput())) return;
      if (typeof result.pdfBase64 !== 'string' || !result.pdfBase64) throw new Error(t('tex.noPdfReturned'));
      setCandidate({ url: pdfObjectUrl(result.pdfBase64), renderId: result.renderId, pageCount: result.pageCount,
        candidate: result.candidate, pageTarget: result.pageTarget, templateId,
        templateName: RESUME_TEMPLATES.find(({ id }) => id === templateId)?.name || (templateId === 'original' ? t('preview.originalLayout') : ''),
        canSave: result.canSave === true && typeof result.renderId === 'string', buffer });
      setDiagnostics(result.diagnostics);
      const layoutWarning = result.aiTargetsLost ? t('tex.aiTargetsLost') : '';
      const expKey = EXPERIENCE_MESSAGE_KEYS[result.experienceStatus];
      setStatus([candidate.canSave ? t('tex.pdfReadyReview') : t('tex.pdfReviewOnly'),
        expKey ? t(expKey) : '', layoutWarning].filter(Boolean).join(' '));
    } catch (error) {
      if (controller.signal.aborted) return;
      conflict = error.code === 'RESUME_VERSION_CONFLICT';
      setStatus(conflict ? t('tex.sourceChangedStale') : error.message, true);
      setDiagnostics(error.diagnostics);
      onViewChange({ redraw: false });
    } finally {
      if (renderRequest === controller) {
        renderRequest = null;
        paint();
        onViewChange({ redraw: false });
      }
    }
  }

  async function saveBuffer() {
    if (save.disabled) return;
    const original = context;
    const selected = candidate;
    saving = true;
    setStatus(t('tex.savingRevision'));
    paint();
    onViewChange({ redraw: false });
    try {
      const signal = AbortSignal.timeout(60_000);
      const pageTarget = pageTargetForSave?.() ?? original.session.result.pageTarget ?? 1;
      const committed = selected.candidate?.id
        ? await request(`${original.endpoint.replace(/\/editor$/, '')}/candidate`, {
          action: 'apply', candidateId: selected.candidate.id, pageTarget,
        }, signal)
        : { draft: await request(`${original.endpoint}/save`, { renderId: selected.renderId, editorId, pageTarget }, signal) };
      const result = committed.draft;
      if (result.resumeId !== original.session.result.resumeId || !Number.isSafeInteger(result.activeVersion)) {
        throw new Error(t('tex.noSavedRevision'));
      }
      if (sameInput(buffers.get(original.bufferKey), selected.buffer)) await store(original.bufferKey, null);
      if (candidate === selected) setCandidate(null);
      if (context?.key === original.key) setStatus(t('preview.savedRevision', { version: result.activeVersion }));
      try {
        await onCommit(original.session, result);
      } catch {
        announce(t('tex.savedReopenViewer', { version: result.activeVersion }));
      }
      return committed;
    } catch (error) {
      if (context?.selector !== original.selector) return;
      conflict = error.code === 'RESUME_VERSION_CONFLICT';
      const expired = error.status === 410 || error.code === 'RENDER_EXPIRED' || error.code === 'RENDER_STALE';
      if (conflict || expired) selected.canSave = false;
      setStatus(conflict ? t('tex.sourceChangedStale') :
        expired ? t('tex.previewExpiredRenderAgain') : error.message, true);
      setDiagnostics(error.diagnostics);
      onViewChange({ redraw: false });
    } finally {
      saving = false;
      paint();
      onViewChange({ redraw: false });
    }
  }

  async function discardCandidate() {
    const selected = candidate;
    const original = context;
    if (!selected || !original || saving) return false;
    if (selected.candidate?.id) {
      await request(`${original.endpoint.replace(/\/editor$/, '')}/candidate`, {
        action: 'discard', candidateId: selected.candidate.id,
      }, AbortSignal.timeout(20_000));
    }
    if (candidate === selected) {
      setCandidate(null);
      if (source && context?.selector === original.selector && selected.templateId &&
          resumeTemplateId(input.value) === selected.templateId && resumeTemplateId(source.latex) !== selected.templateId) {
        try {
          switchTemplate(resumeTemplateId(source.latex));
        } catch (error) {
          setStatus(error.message, true);
        }
      }
    }
    if (context?.selector === original.selector) paint();
    return true;
  }

  async function reloadSource() {
    if (reload.disabled || !context) return;
    const original = context;
    if (activeBuffer() && !window.confirm(t('tex.confirmReloadDiscard'))) return;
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
    void setOpenState(!open, { animate: true });
  });

  if (splitter) {
    const stopResize = (event) => {
      if (activePointerId === null || (event?.pointerId !== undefined && event.pointerId !== activePointerId)) return;
      if (splitter.hasPointerCapture?.(activePointerId)) {
        splitter.releasePointerCapture(activePointerId);
      }
      activePointerId = null;
      main.removeAttribute('data-resizing');
    };

    splitter.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || splitter.hidden) return;
      event.preventDefault();
      activePointerId = event.pointerId;
      splitter.setPointerCapture?.(event.pointerId);
      main.setAttribute('data-resizing', '');
    });

    splitter.addEventListener('pointermove', (event) => {
      if (event.pointerId !== activePointerId) return;
      const rect = main.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((event.clientX - rect.left) / rect.width) * 100;
      applySplit(pct);
    });

    splitter.addEventListener('pointerup', stopResize);
    splitter.addEventListener('pointercancel', stopResize);

    splitter.addEventListener('dblclick', () => {
      applySplit(48);
    });

    splitter.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        applySplit(splitPercent - 4);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        applySplit(splitPercent + 4);
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        applySplit(48);
      }
    });
  }
  input.addEventListener('input', () => {
    updateBuffer();
    updateSuggestions();
  });
  input.addEventListener('scroll', () => {
    syncScroll();
    hideSuggestions();
  });
  input.addEventListener('keydown', (event) => {
    if (event.ctrlKey && !event.metaKey && !event.altKey && event.code === 'Space') {
      event.preventDefault();
      updateSuggestions({ explicit: true });
      return;
    }
    if (!suggestState) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      suggestState.activeIndex = (suggestState.activeIndex + 1) % suggestState.items.length;
      renderSuggestOptions();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      suggestState.activeIndex = (suggestState.activeIndex - 1 + suggestState.items.length) % suggestState.items.length;
      renderSuggestOptions();
    } else if ((event.key === 'Tab' || event.key === 'Enter') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      applySuggestion(suggestState.activeIndex);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hideSuggestions();
    }
  });
  input.addEventListener('keyup', (event) => {
    if (!suggestState || ['ArrowDown', 'ArrowUp', 'Tab', 'Enter', 'Escape'].includes(event.key)) return;
    if (input.selectionStart !== input.selectionEnd ||
        input.selectionStart < suggestState.replaceStart ||
        input.selectionStart > suggestState.replaceEnd) {
      hideSuggestions();
    }
  });
  input.addEventListener('click', () => {
    if (!suggestState) return;
    if (input.selectionStart !== input.selectionEnd ||
        input.selectionStart < suggestState.replaceStart ||
        input.selectionStart > suggestState.replaceEnd) {
      hideSuggestions();
    }
  });
  input.addEventListener('blur', hideSuggestions);
  suggest.addEventListener('mousedown', (event) => {
    const option = event.target.closest?.('.tex-suggest-item');
    if (!option) return;
    event.preventDefault();
    const index = Number(option.dataset.index);
    if (Number.isInteger(index)) applySuggestion(index);
  });
  includeExperience.addEventListener('change', () => updateBuffer({ experienceChange: true }));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      announce(t('tex.copiedTex'));
    } catch {
      announce(t('tex.copyTexFailed'));
    }
  });
  onLanguageChange(() => {
    for (const entry of templateOptions) {
      entry.option.title = translateTemplateDescription(entry.id, entry.description);
    }
    for (const entry of templateCards) {
      if (entry.description) entry.el.title = translateTemplateDescription(entry.id, entry.description);
    }
    if (context) paint();
  });
  reload.addEventListener('click', reloadSource);
  template.addEventListener('change', () => renderBuffer(template.value));
  const closeTemplatePopover = () => {
    try {
      if (templatePopover?.matches?.(':popover-open')) templatePopover.hidePopover();
    } catch {
      // ignore on older runtimes
    }
  };
  if (templatePopover && templateButton) {
    templateButton.addEventListener('click', (event) => {
      if (templateButton.getAttribute?.('aria-disabled') === 'true') {
        event.preventDefault();
        closeTemplatePopover();
      }
    });
    templatePopover.addEventListener('beforetoggle', (event) => {
      if (event.newState === 'open' && templateButton.getAttribute?.('aria-disabled') === 'true') {
        event.preventDefault();
      }
    });
    templatePopover.addEventListener('toggle', (event) => {
      const isOpen = event.newState === 'open';
      templateButton.setAttribute('aria-expanded', String(isOpen));
      if (!isOpen) return;
      if (typeof CSS !== 'undefined' && !CSS.supports?.('position-area', 'block-end') &&
          templateButton.getBoundingClientRect && templatePopover.getBoundingClientRect) {
        const triggerRect = templateButton.getBoundingClientRect();
        const menuRect = templatePopover.getBoundingClientRect();
        const below = triggerRect.bottom + 6 + menuRect.height <= window.innerHeight;
        templatePopover.style.top = `${Math.max(8, below ? triggerRect.bottom + 6 : triggerRect.top - menuRect.height - 6)}px`;
        templatePopover.style.left = `${Math.max(8, Math.min(triggerRect.right - menuRect.width, window.innerWidth - menuRect.width - 8))}px`;
      }
      const activeCard = templateCards.find((entry) => entry.id === template.value)?.el;
      activeCard?.focus?.({ preventScroll: true });
    });
  }
  for (const entry of templateCards) {
    entry.el.addEventListener('click', () => {
      if (template.disabled) return;
      closeTemplatePopover();
      if (template.value === entry.id) return;
      template.value = entry.id;
      void renderBuffer(entry.id);
    });
  }
  render.addEventListener('click', () => renderBuffer());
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
    setRestoring(value) {
      restoring = value;
      paint();
      onViewChange({ redraw: false });
    },
    saveBuffer,
    discardCandidate,
    hasDirtyBuffer: () => Boolean(context && buffers.has(context.bufferKey)),
    currentPdf: () => candidate && { ...candidate, stale: isStale() || !sameInput(candidate.buffer, renderInput()) },
    isOpen: () => paneOpen,
    isRendering: () => Boolean(renderRequest),
    statusInfo: () => ({ text: statusText, error: statusError }),
    isMutationPending: () => saving || Boolean(renderRequest) || restoring,
  };
}

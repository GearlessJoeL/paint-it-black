import { resumeFilePath } from '../resume-artifacts.js';
import { encodeResumeUpload, resumeUploadFormat } from '../resume-upload.js';

const TYPE_LABELS = { master: 'Master', draft: 'Tailored draft', loose: 'Loose file', legacy: 'Legacy resume' };

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, run, primary = false) {
  const button = element('button', label, `btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-xs`);
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

function displayDate(date) {
  return date && Number.isFinite(Date.parse(date))
    ? new Date(date).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '';
}

function exportName(item, format, version) {
  const basename = (item.filename || item.name).replace(/\.(?:pdf|tex)$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-');
  return `${basename || 'resume'}${version ? `-v${version}` : ''}.${format}`;
}

export function wireResumeLibrary({ getServerUrl, getBackend, activate, setEditorVisible, exportFile, onTrash }) {
  const byId = (id) => document.getElementById(id);
  const view = byId('resumes-view');
  const toggle = byId('btn-open-resumes');
  const back = byId('btn-resumes-back');
  const list = byId('resumes-list');
  const search = byId('resumes-search');
  const sort = byId('resumes-sort');
  const kind = byId('resumes-kind');
  const trashToggle = byId('btn-resumes-trash');
  const status = byId('resumes-status');
  const retry = byId('btn-resumes-retry');
  const prompt = byId('resume-action-dialog');
  const replacement = byId('resume-replacement');
  const upload = byId('resumes-import-file');
  let collection = null;
  let baseUrl = '';
  let listRequest;
  let preview;
  let showingTrash = false;
  let busy = false;
  let listOffset = 0;

  function announce(text = '', error = false) {
    status.textContent = text;
    status.toggleAttribute('data-error', error);
  }

  async function request(resource, { body, signal = AbortSignal.timeout(15_000) } = {}) {
    const options = { cache: 'no-store', credentials: 'omit', redirect: 'error', signal };
    if (body !== undefined) Object.assign(options, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const response = await fetch(`${baseUrl}${resource}`, options);
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || `The companion returned HTTP ${response.status}.`);
    return data;
  }

  function clearPreview() {
    if (!preview) return;
    preview.controller?.abort();
    preview.trigger.setAttribute('aria-expanded', 'false');
    preview.markup.remove();
    preview = null;
  }

  function setOpen(open) {
    if (!open) listOffset = list.scrollTop;
    view.hidden = !open;
    toggle.setAttribute('aria-pressed', String(open));
    setEditorVisible(!open);
    if (!open) {
      listRequest?.abort();
      listRequest = null;
      clearPreview();
      toggle.focus();
      return;
    }
    list.scrollTop = listOffset;
    search.focus();
    void refresh();
  }

  async function refresh(notice = '') {
    listRequest?.abort();
    const controller = new AbortController();
    listRequest = controller;
    const nextBase = getServerUrl();
    if (baseUrl !== nextBase) {
      baseUrl = nextBase;
      collection = null;
      renderRows();
    }
    retry.hidden = true;
    announce('Loading resumes…');
    try {
      const data = await request('/api/resumes', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
      if (listRequest !== controller) return;
      if (!Array.isArray(data?.items) || !Array.isArray(data?.trash)) throw new Error('The companion returned an invalid resume list.');
      collection = data;
      renderRows();
      announce(notice);
    } catch (error) {
      if (listRequest !== controller) return;
      announce(error.name === 'TypeError' ? 'Could not reach the local companion.' : error.message, true);
      retry.hidden = false;
    } finally {
      if (listRequest === controller) listRequest = null;
    }
  }

  async function mutate(operation) {
    if (busy || listRequest) return;
    if (baseUrl !== getServerUrl()) {
      await refresh('The companion address changed. Select the resume again.');
      return;
    }
    busy = true;
    list.inert = true;
    back.disabled = toggle.disabled = true;
    try {
      await operation();
    } catch (error) {
      announce(error.name === 'TypeError' ? 'Could not reach the local companion.' : error.message, true);
    } finally {
      busy = false;
      list.inert = false;
      back.disabled = toggle.disabled = false;
    }
  }

  function confirmAction({ title, description, confirm, replacements }) {
    byId('resume-action-title').textContent = title;
    byId('resume-action-description').textContent = description;
    byId('btn-confirm-resume-action').textContent = confirm;
    byId('resume-replacement-field').hidden = !replacements;
    replacement.disabled = !replacements;
    replacement.replaceChildren(new Option('Choose a master', ''), ...(replacements || []).map(({ name, id, workspaceLabel }) =>
      new Option([name, workspaceLabel].filter(Boolean).join(' · '), id)));
    prompt.returnValue = '';
    prompt.showModal();
    return new Promise((resolve) => prompt.addEventListener('close', () => {
      resolve(prompt.returnValue === 'confirm' ? { replacementId: replacement.value } : null);
    }, { once: true }));
  }

  function exportAsset(item, format, version) {
    if (baseUrl !== getServerUrl()) {
      void refresh('The companion address changed. Select the resume again.');
      return;
    }
    void exportFile(`${baseUrl}${resumeFilePath(item.id, format, version)}`, exportName(item, format, version));
  }

  function openPreview(item, row, trigger) {
    const wasOpen = preview?.item.id === item.id;
    clearPreview();
    if (wasOpen) return;
    const markup = element('section', '', 'resume-inline-preview');
    markup.id = 'resume-inline-preview';
    markup.setAttribute('aria-label', `Quick preview of ${item.name}`);
    trigger.setAttribute('aria-expanded', 'true');
    const controls = element('div', '', 'field-grid');
    const stage = element('div', '', 'resume-preview-stage');
    const progress = element('p', '', 'field-hint');
    progress.setAttribute('role', 'status');
    const version = document.createElement('select');
    version.id = 'resume-preview-version';
    const current = item.activeVersion ? `Current (v${item.activeVersion})` : 'Current';
    const versions = item.versions || [];
    version.replaceChildren(new Option(current, ''), ...versions.map((entry) => new Option(`v${entry.version}`, entry.version)));
    const versionField = element('div', '', 'field');
    const versionLabel = element('label', 'Revision');
    versionLabel.htmlFor = version.id;
    versionField.append(versionLabel, version);
    versionField.hidden = versions.length === 0;
    const formatField = element('div', '', 'field');
    const format = document.createElement('select');
    format.id = 'resume-preview-format';
    const formatLabel = element('label', 'Format');
    formatLabel.htmlFor = format.id;
    formatField.append(formatLabel, format);
    controls.append(versionField, formatField);
    const exportButton = action('Export', () => exportAsset(item, format.value, version.value));
    markup.append(controls, progress, stage, exportButton);
    row.append(markup);
    const currentPreview = { item, trigger, markup, controller: null };
    preview = currentPreview;

    async function renderPreview() {
      currentPreview.controller?.abort();
      const controller = new AbortController();
      currentPreview.controller = controller;
      stage.replaceChildren();
      if (!format.value) {
        progress.textContent = 'No preview is available for this revision.';
        return;
      }
      progress.textContent = 'Loading preview…';
      try {
        const path = resumeFilePath(item.id, format.value, version.value);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        if (format.value === 'pdf') {
          const { renderPdfPreview } = await import('./pdf-preview.js');
          if (signal.aborted) return;
          await renderPdfPreview({ pdfUrl: `${baseUrl}${path}`, containerEl: stage, signal, forceReload: true });
        } else {
          const response = await fetch(`${baseUrl}${path}`, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const source = await response.text();
          if (!signal.aborted) stage.replaceChildren(element('pre', source));
        }
        if (!controller.signal.aborted) progress.textContent = signal.aborted ? 'Preview timed out.' : '';
      } catch (error) {
        if (!controller.signal.aborted) progress.textContent = `Could not load preview. ${error.message}`;
      }
    }

    function updateFormats() {
      const assets = versions.find((entry) => String(entry.version) === version.value) || item;
      const previousFormat = format.value;
      const formats = [];
      if (assets.hasPdf) formats.push(new Option('PDF', 'pdf'));
      if (assets.hasTex) formats.push(new Option('LaTeX', 'tex'));
      format.replaceChildren(...formats);
      if (formats.some((option) => option.value === previousFormat)) format.value = previousFormat;
      format.disabled = !formats.length;
      exportButton.disabled = !formats.length;
      void renderPreview();
    }

    version.addEventListener('change', updateFormats);
    format.addEventListener('change', () => { void renderPreview(); });
    updateFormats();
  }

  async function load(item) {
    if (item.kind === 'loose' && !item.hasTex && item.hasPdf) {
      const confirmed = await confirmAction({
        title: 'Convert this PDF?', confirm: 'Convert and load',
        description: `Loading ${item.name} sends its extracted text to the selected AI backend to create editable LaTeX.`,
      });
      if (!confirmed) return;
    }
    await mutate(async () => {
      announce(item.kind === 'loose' && !item.hasTex ? 'Converting resume…' : 'Loading resume…');
      const result = await request(`/api/resumes/${encodeURIComponent(item.id)}/load`, {
        body: getBackend(), signal: AbortSignal.timeout(12 * 60_000),
      });
      await activate(result);
      setOpen(false);
    });
  }

  async function trash(item) {
    const replacements = item.active ? collection.items.filter((entry) => entry.kind === 'master' && entry.canLoad && entry.id !== item.id) : null;
    if (item.active && replacements.length === 0) {
      announce('Import or choose another master before moving the active master to Trash.', true);
      return;
    }
    const revisions = (item.versions || []).map(({ version }) => `v${version}`);
    const revisionNotice = revisions.length
      ? ` ${revisions.length} saved ${revisions.length === 1 ? 'revision' : 'revisions'} will move with it (${revisions.join(', ')}).` : '';
    const options = await confirmAction({
      title: 'Move resume to Trash?', confirm: 'Move to Trash', replacements,
      description: `${item.name} will move to Trash.${revisionNotice}${item.active ? ' Choose the master to use in its place.' : ''}`,
    });
    if (!options) return;
    await mutate(async () => {
      announce('Moving resume to Trash…');
      await request(`/api/resumes/${encodeURIComponent(item.id)}/trash`, { body: item.active ? options : {} });
      await onTrash(item, options.replacementId);
      await refresh('Resume moved to Trash.');
    });
  }

  function restore(item) {
    return mutate(async () => {
      announce('Restoring resume…');
      await request(`/api/resumes/${encodeURIComponent(item.id)}/restore`, { body: {} });
      await refresh('Resume restored.');
    });
  }

  async function importRevision(file) {
    const format = resumeUploadFormat(file);
    if (!format) {
      announce('Choose a PDF or LaTeX (.tex) resume up to 8 MB.', true);
      return;
    }
    if (format === 'pdf' && !await confirmAction({
      title: 'Import this PDF as a revision?', confirm: 'Import revision',
      description: 'The selected AI backend will convert the extracted text. The active master stays in use.',
    })) return;
    await mutate(async () => {
      announce('Importing revision…');
      await request('/api/setup/resume', {
        body: { filename: file.name, format, contentBase64: await encodeResumeUpload(file), ...getBackend(), activate: false },
        signal: AbortSignal.timeout(12 * 60_000),
      });
      await refresh('Revision imported as a separate master.');
    });
  }

  function renderRow(item) {
    const row = element('li', '', 'resume-row');
    row.dataset.resumeId = item.id;
    const meta = [TYPE_LABELS[item.kind], item.workspaceLabel, item.active ? 'Active master' : '', displayDate(showingTrash ? item.deletedAt : item.updatedAt)];
    const actions = element('div', '', 'resume-row-actions');
    if (showingTrash) {
      actions.append(action('Restore', () => { void restore(item); }, true));
    } else {
      if (item.canLoad) actions.append(action('Load', () => { void load(item); }, true));
      if (item.hasPdf || item.hasTex || item.versions?.some((entry) => entry.hasPdf || entry.hasTex)) {
        const trigger = action('Preview', () => openPreview(item, row, trigger));
        trigger.setAttribute('aria-expanded', 'false');
        actions.append(trigger);
      }
      if (item.hasPdf || item.hasTex) {
        const format = item.hasPdf ? 'pdf' : 'tex';
        actions.append(action(item.hasPdf ? 'Export PDF' : 'Export LaTeX', () => exportAsset(item, format)));
      }
      if (item.kind === 'master') actions.append(action('Import revision', () => upload.click()));
      if (item.canDelete) actions.append(action('Delete', () => { void trash(item); }));
    }
    row.append(element('p', item.name, 'resume-row-name'), element('p', meta.filter(Boolean).join(' · '), 'field-hint'), actions);
    return row;
  }

  function renderRows() {
    const scrollTop = list.scrollTop;
    clearPreview();
    if (!collection) {
      list.replaceChildren();
      return;
    }
    const query = search.value.trim().toLocaleLowerCase();
    const input = showingTrash ? collection.trash : collection.items;
    const items = input.filter((item) => (showingTrash || !kind.value || item.kind === kind.value) &&
      [item.name, item.filename, item.workspaceLabel, item.companyName, item.jobTitle].filter(Boolean).join(' ').toLocaleLowerCase().includes(query));
    const date = (item) => Date.parse(showingTrash ? item.deletedAt : item.updatedAt) || 0;
    items.sort((a, b) => {
      if (sort.value === 'name') return a.name.localeCompare(b.name);
      if (sort.value === 'name-desc') return b.name.localeCompare(a.name);
      const order = sort.value === 'oldest' ? date(a) - date(b) : date(b) - date(a);
      return order || a.name.localeCompare(b.name);
    });
    const empty = input.length ? 'No resumes match your search.' : showingTrash ? 'Trash is empty.' : 'No managed resumes yet.';
    list.replaceChildren(...(items.length ? items.map(renderRow) : [element('li', empty, 'resume-list-empty')]));
    list.scrollTop = scrollTop;
  }

  toggle.addEventListener('click', () => setOpen(view.hidden));
  back.addEventListener('click', () => setOpen(false));
  retry.addEventListener('click', () => { void refresh(); });
  trashToggle.addEventListener('click', () => {
    showingTrash = !showingTrash;
    trashToggle.setAttribute('aria-pressed', String(showingTrash));
    byId('resumes-title').textContent = showingTrash ? 'Trash' : 'Resumes';
    byId('resumes-kind-field').hidden = showingTrash;
    announce();
    renderRows();
  });
  search.addEventListener('input', renderRows);
  for (const select of [kind, sort]) select.addEventListener('change', renderRows);
  upload.addEventListener('change', () => {
    const file = upload.files[0];
    upload.value = '';
    if (file) void importRevision(file);
  });
}

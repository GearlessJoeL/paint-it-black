import { displayUrlHost, filterResumePositions, groupResumePositions, safeHttpUrl } from './resume-positions.js';
import { companionFetch } from '../companion-client.js';

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, className, run) {
  const button = element('button', label, `btn btn-secondary btn-xs ${className}`);
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

function displayDate(date) {
  return date && Number.isFinite(Date.parse(date))
    ? new Date(date).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '';
}

function canPreviewArchive(archive) {
  return Boolean(archive && (archive.hasPdf || archive.hasTex || (archive.versions || []).some((v) => v.hasPdf || v.hasTex)));
}

function preferredPreviewVersion(archive) {
  if (archive.hasPdf && archive.kind !== 'legacy') return undefined;
  return (archive.versions || [])
    .filter(({ hasPdf }) => hasPdf)
    .sort((a, b) => b.version - a.version)[0]?.version;
}

function archiveLabel(archive) {
  const origin = archive.kind === 'legacy' ? 'Legacy archive' : archive.workspaceLabel;
  return [origin, displayDate(archive.updatedAt)].filter(Boolean).join(' · ') || 'Saved archive';
}

export function wireResumeLibrary({ getServerUrl, activate, openQuickView, setEditorVisible, onDeleted }) {
  const byId = (id) => document.getElementById(id);
  const view = byId('resumes-view');
  const toggle = byId('btn-open-resumes');
  const back = byId('btn-resumes-back');
  const list = byId('resumes-list');
  const search = byId('resumes-search');
  const sort = byId('resumes-sort');
  const status = byId('resumes-status');
  const retry = byId('btn-resumes-retry');
  const prompt = byId('resume-action-dialog');
  const deleteArchive = byId('resume-delete-archive');
  const selections = new Map();
  let positions = null;
  let baseUrl = '';
  let listRequest;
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
    const response = await companionFetch(baseUrl, resource, options);
    if (response.status === 404 && resource === '/api/resumes') {
      throw new Error('This companion version does not support Resumes. Restart the companion from the updated installation, then click Reload resumes.');
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || `The companion returned HTTP ${response.status}.`);
    return data;
  }

  function showCollection(data, notice) {
    if (!Array.isArray(data?.items)) throw new Error('The companion returned an invalid resume list.');
    positions = groupResumePositions(data.items);
    renderRows();
    announce(notice);
  }

  function setOpen(open) {
    if (!open) listOffset = list.scrollTop;
    view.hidden = !open;
    toggle.setAttribute('aria-pressed', String(open));
    setEditorVisible(!open);
    if (!open) {
      listRequest?.abort();
      listRequest = null;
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
      positions = null;
      selections.clear();
      renderRows();
    }
    retry.hidden = true;
    announce('Loading resumes…');
    try {
      const data = await request('/api/resumes', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
      if (listRequest !== controller) return;
      showCollection(data, notice);
    } catch (error) {
      if (listRequest !== controller) return;
      positions = null;
      renderRows();
      announce(error.name === 'TypeError' ? 'Could not reach the local companion. Start it, then click Reload resumes.' : error.message, true);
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

  function selectedArchive(position) {
    return position.archives.find(({ id }) => id === selections.get(position.key)) ||
      position.archives.find(({ canLoad }) => canLoad) || position.archives[0];
  }

  function confirmDeletion(position, archives) {
    const description = byId('resume-action-description');
    const preferred = selectedArchive(position);
    byId('resume-action-title').textContent = 'Permanently delete this resume?';
    byId('btn-confirm-resume-action').textContent = 'Delete permanently';
    byId('resume-delete-archive-field').hidden = archives.length < 2;
    deleteArchive.disabled = archives.length < 2;
    deleteArchive.replaceChildren(...archives.map((archive) => new Option(archiveLabel(archive), archive.id)));
    deleteArchive.value = archives.includes(preferred) ? preferred.id : archives[0].id;

    function describe() {
      const archive = archives.find(({ id }) => id === deleteArchive.value);
      const versions = (archive.versions || []).map(({ version }) => `v${version}`);
      const label = position.archives.length > 1 || archive.kind === 'legacy' ? ` (${archiveLabel(archive)})` : '';
      const details = versions.length ? ` This includes saved ${versions.length === 1 ? 'revision' : 'revisions'} ${versions.join(', ')}.` : '';
      description.textContent = `The local files for ${position.name}${label} will be permanently deleted.${details}`;
    }

    describe();
    deleteArchive.addEventListener('change', describe);
    prompt.returnValue = '';
    return new Promise((resolve) => {
      prompt.addEventListener('close', () => {
        deleteArchive.removeEventListener('change', describe);
        resolve(prompt.returnValue === 'confirm' ? archives.find(({ id }) => id === deleteArchive.value) : null);
      }, { once: true });
      prompt.showModal();
    });
  }

  async function quickView(position) {
    const archive = selectedArchive(position);
    if (!canPreviewArchive(archive)) return;
    await mutate(async () => {
      announce('Opening preview…');
      const version = preferredPreviewVersion(archive);
      const data = await request(`/api/resumes/${encodeURIComponent(archive.id)}`, { body: version ? { version } : {} });
      if (!data?.draft || !data.resumeId) {
        throw new Error('The companion could not open a preview for this resume.');
      }
      const viewingVersion = data.viewingVersion || data.draft.viewingVersion || data.draft.activeVersion || 1;
      const details = { ...data.draft, resumeId: data.resumeId, retrievedVersion: viewingVersion };
      await openQuickView({ serverUrl: baseUrl, result: details, viewingVersion });
      announce('');
    });
  }

  async function retrieve(position) {
    const archive = selectedArchive(position);
    await mutate(async () => {
      announce('Opening resume…');
      const result = await request(`/api/resumes/${encodeURIComponent(archive.id)}/load`, { body: {} });
      await activate(result);
      setOpen(false);
    });
  }

  async function deleteResume(position) {
    const archive = await confirmDeletion(position, position.archives.filter(({ canDelete }) => canDelete));
    if (!archive) return;
    await mutate(async () => {
      announce('Deleting resume…');
      const data = await request(`/api/resumes/${encodeURIComponent(archive.id)}/delete`, { body: {} });
      if (selections.get(position.key) === archive.id) selections.delete(position.key);
      await onDeleted(archive);
      showCollection(data, 'Resume deleted.');
    });
  }

  function renderRow(position) {
    const row = element('li', '', 'resume-row');
    row.dataset.position = position.key;
    const actions = element('div', '', 'resume-row-actions');
    const selectedUrl = () => safeHttpUrl(selectedArchive(position)?.sourceUrl);
    const quickViewButton = action('Quick View', 'resume-quick-view', () => { void quickView(position); });
    quickViewButton.disabled = !canPreviewArchive(selectedArchive(position));
    if (quickViewButton.disabled) quickViewButton.title = 'No preview is available for this position yet.';
    const retrieveButton = action('Open in Editor', 'resume-retrieve', () => { void retrieve(position); });
    const openJobButton = action('Job Post', 'resume-open-job', async () => {
      const url = selectedUrl();
      if (!url) return;
      try {
        await chrome.tabs.create({ url });
      } catch (error) {
        announce(error?.message || 'Could not open job post.', true);
      }
    });
    const syncOpenJobButton = () => {
      const url = selectedUrl();
      openJobButton.hidden = !url;
      if (url) {
        const host = displayUrlHost(url);
        openJobButton.title = host ? `Open job post (${host})` : 'Open job post';
        openJobButton.setAttribute('aria-label', `Open job post for ${position.name}`);
      } else {
        openJobButton.title = '';
        openJobButton.removeAttribute('aria-label');
      }
    };
    syncOpenJobButton();
    const deleteButton = action('Delete', 'resume-delete', () => { void deleteResume(position); });
    deleteButton.disabled = !position.archives.some(({ canDelete }) => canDelete);
    actions.append(quickViewButton, retrieveButton, openJobButton, deleteButton);
    row.append(element('h2', position.name, 'resume-row-name'));
    const date = displayDate(position.updatedAt);
    if (date) row.append(element('p', date, 'resume-row-meta'));
    if (position.archives.length > 1) {
      const archiveSelect = document.createElement('select');
      archiveSelect.className = 'resume-archive-select';
      archiveSelect.setAttribute('aria-label', 'Archive');
      archiveSelect.replaceChildren(...position.archives.map((archive) => new Option(archiveLabel(archive), archive.id)));
      archiveSelect.value = selectedArchive(position).id;
      archiveSelect.addEventListener('change', () => {
        selections.set(position.key, archiveSelect.value);
        quickViewButton.disabled = !canPreviewArchive(selectedArchive(position));
        quickViewButton.title = quickViewButton.disabled ? 'No preview is available for this position yet.' : '';
        syncOpenJobButton();
      });
      row.append(archiveSelect);
    }
    row.append(actions);
    return row;
  }

  function renderRows() {
    const scrollTop = list.scrollTop;
    if (!positions) {
      list.replaceChildren();
      return;
    }
    const items = filterResumePositions(positions, search.value, sort.value);
    const empty = positions.length ? 'No positions match your search.' : 'No tailored resumes yet.';
    list.replaceChildren(...(items.length ? items.map(renderRow) : [element('li', empty, 'resume-list-empty')]));
    list.scrollTop = scrollTop;
  }

  toggle.addEventListener('click', () => setOpen(view.hidden));
  back.addEventListener('click', () => setOpen(false));
  retry.addEventListener('click', () => { void refresh(); });
  search.addEventListener('input', renderRows);
  sort.addEventListener('change', renderRows);
}

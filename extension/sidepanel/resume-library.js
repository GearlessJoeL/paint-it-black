import { displayUrlHost, filterResumePositions, groupResumePositions, safeHttpUrl } from './resume-positions.js';
import { companionFetch } from '../companion-client.js';
import { formatDateLocale, onLanguageChange, t } from '../shared/i18n.js';

const EYE_ICON = 'M2.5 10S5.2 5 10 5s7.5 5 7.5 5-2.7 5-7.5 5-7.5-5-7.5-5Z M12 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z';
const OPEN_LINK_ICON = 'M11 4h5v5 M9 11l7-7 M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V6.5A1.5 1.5 0 0 1 5 5h3.5';

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, className, run, iconPath) {
  const button = element('button', label, `btn btn-secondary btn-xs ${className}`);
  button.type = 'button';
  button.addEventListener('click', run);
  if (iconPath) {
    const namespace = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(namespace, 'svg');
    for (const [name, value] of Object.entries({
      'aria-hidden': 'true', viewBox: '0 0 20 20', width: '14', height: '14', fill: 'none',
      stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    })) icon.setAttribute(name, value);
    const path = document.createElementNS(namespace, 'path');
    path.setAttribute('d', iconPath);
    icon.append(path);
    button.prepend(icon);
  }
  return button;
}

function displayDate(date) {
  return date && Number.isFinite(Date.parse(date))
    ? new Date(date).toLocaleDateString(formatDateLocale(), { dateStyle: 'medium' }) : '';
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
  const origin = archive.kind === 'legacy' ? t('resumes.legacyArchive') : archive.workspaceLabel;
  return [origin, displayDate(archive.updatedAt)].filter(Boolean).join(' · ') || t('resumes.savedArchive');
}

export function wireResumeLibrary({ getServerUrl, activate, openReadOnlyPreview, setEditorVisible, onDeleted }) {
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
      throw new Error(t('resumes.unsupportedCompanion'));
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || t('resumes.httpError', { status: response.status }));
    return data;
  }

  function showCollection(data, notice) {
    if (!Array.isArray(data?.items)) throw new Error(t('resumes.invalidList'));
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
    announce(t('resumes.loading'));
    try {
      const data = await request('/api/resumes', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
      if (listRequest !== controller) return;
      showCollection(data, notice);
    } catch (error) {
      if (listRequest !== controller) return;
      positions = null;
      renderRows();
      announce(error.name === 'TypeError' ? t('resumes.unreachableReload') : error.message, true);
      retry.hidden = false;
    } finally {
      if (listRequest === controller) listRequest = null;
    }
  }

  async function mutate(operation) {
    if (busy || listRequest) return;
    if (baseUrl !== getServerUrl()) {
      await refresh(t('resumes.addressChanged'));
      return;
    }
    busy = true;
    list.inert = true;
    back.disabled = toggle.disabled = true;
    try {
      await operation();
    } catch (error) {
      announce(error.name === 'TypeError' ? t('resumes.unreachable') : error.message, true);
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
    byId('resume-action-title').textContent = t('resumes.deleteTitle');
    byId('btn-confirm-resume-action').textContent = t('resumes.deleteConfirm');
    byId('resume-delete-archive-field').hidden = archives.length < 2;
    deleteArchive.disabled = archives.length < 2;
    deleteArchive.replaceChildren(...archives.map((archive) => new Option(archiveLabel(archive), archive.id)));
    deleteArchive.value = archives.includes(preferred) ? preferred.id : archives[0].id;

    function describe() {
      const archive = archives.find(({ id }) => id === deleteArchive.value);
      const versions = (archive.versions || []).map(({ version }) => `v${version}`);
      const label = position.archives.length > 1 || archive.kind === 'legacy' ? ` (${archiveLabel(archive)})` : '';
      const details = versions.length
        ? t('resumes.deleteVersionsDetail', {
          unit: versions.length === 1 ? t('resumes.revisionOne') : t('resumes.revisionMany'),
          versions: versions.join(', '),
        })
        : '';
      description.textContent = t('resumes.deleteDesc', { name: position.name, label, details });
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

  async function viewResume(position) {
    const archive = selectedArchive(position);
    await mutate(async () => {
      announce(t('resumes.opening'));
      if (archive.canLoad) {
        const result = await request(`/api/resumes/${encodeURIComponent(archive.id)}/load`, { body: {} });
        await activate(result);
        setOpen(false);
        return;
      }

      const version = preferredPreviewVersion(archive);
      const data = await request(`/api/resumes/${encodeURIComponent(archive.id)}`, { body: version ? { version } : {} });
      if (!data?.draft || !data.resumeId) {
        throw new Error(t('resumes.previewFailed'));
      }
      const viewingVersion = data.viewingVersion || data.draft.viewingVersion || data.draft.activeVersion || 1;
      const details = { ...data.draft, resumeId: data.resumeId, retrievedVersion: viewingVersion };
      await openReadOnlyPreview({ serverUrl: baseUrl, result: details, viewingVersion });
      announce('');
    });
  }

  async function deleteResume(position) {
    const archive = await confirmDeletion(position, position.archives.filter(({ canDelete }) => canDelete));
    if (!archive) return;
    await mutate(async () => {
      announce(t('resumes.deleting'));
      const data = await request(`/api/resumes/${encodeURIComponent(archive.id)}/delete`, { body: {} });
      if (selections.get(position.key) === archive.id) selections.delete(position.key);
      await onDeleted(archive);
      showCollection(data, t('resumes.deleted'));
    });
  }

  function renderRow(position) {
    const row = element('li', '', 'resume-row');
    row.dataset.position = position.key;
    const actions = element('div', '', 'resume-row-actions');
    const selectedUrl = () => safeHttpUrl(selectedArchive(position)?.sourceUrl);
    const viewButton = action(t('common.view'), 'resume-retrieve', () => { void viewResume(position); }, EYE_ICON);
    const openJobButton = action(t('common.jobPost'), 'resume-open-job', async () => {
      const url = selectedUrl();
      if (!url) return;
      try {
        await chrome.tabs.create({ url });
      } catch (error) {
        announce(error?.message || t('resumes.openJobFailed'), true);
      }
    }, OPEN_LINK_ICON);
    const syncArchiveActions = () => {
      const archive = selectedArchive(position);
      viewButton.disabled = !archive.canLoad && !canPreviewArchive(archive);
      viewButton.title = viewButton.disabled ? t('resumes.noPreviewYet') : '';
      const url = selectedUrl();
      openJobButton.hidden = !url;
      if (url) {
        const host = displayUrlHost(url);
        openJobButton.title = host ? t('sp.openJobPostHost', { host }) : t('sp.openJobPost');
        openJobButton.setAttribute('aria-label', t('resumes.openJobForAria', { name: position.name }));
      } else {
        openJobButton.title = '';
        openJobButton.removeAttribute('aria-label');
      }
    };
    syncArchiveActions();
    const deleteButton = action(t('common.delete'), 'resume-delete', () => { void deleteResume(position); });
    deleteButton.disabled = !position.archives.some(({ canDelete }) => canDelete);
    actions.append(viewButton, openJobButton, deleteButton);
    row.append(element('h2', position.name, 'resume-row-name'));
    const date = displayDate(position.updatedAt);
    if (date) row.append(element('p', date, 'resume-row-meta'));
    if (position.archives.length > 1) {
      const archiveSelect = document.createElement('select');
      archiveSelect.className = 'resume-archive-select';
      archiveSelect.setAttribute('aria-label', t('common.archive'));
      archiveSelect.replaceChildren(...position.archives.map((archive) => new Option(archiveLabel(archive), archive.id)));
      archiveSelect.value = selectedArchive(position).id;
      archiveSelect.addEventListener('change', () => {
        selections.set(position.key, archiveSelect.value);
        syncArchiveActions();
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
    const empty = positions.length ? t('resumes.noMatches') : t('resumes.empty');
    list.replaceChildren(...(items.length ? items.map(renderRow) : [element('li', empty, 'resume-list-empty')]));
    list.scrollTop = scrollTop;
  }

  toggle.addEventListener('click', () => setOpen(view.hidden));
  back.addEventListener('click', () => setOpen(false));
  retry.addEventListener('click', () => { void refresh(); });
  search.addEventListener('input', renderRows);
  sort.addEventListener('change', renderRows);
  onLanguageChange(() => { if (!view.hidden) renderRows(); });
}

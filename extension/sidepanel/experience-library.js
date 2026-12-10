import { experienceResumeWording, experienceWordingMode } from '../shared/experience-wording.js';

const SOURCE_LABELS = {
  'active-resume': 'Active resume',
  'commented-resume': 'Resume comment',
  chat: 'Chat',
  manual: 'Manually added',
};
function button(label, onClick, primary = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-xs`;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

export function wireExperienceLibrary({ getServerUrl, getResumeScope, getAgentSettings, composer, onClose }) {
  const byId = (id) => document.getElementById(id);
  const dialog = byId('experiences-dialog');
  const status = byId('experiences-status');
  const scope = byId('experiences-scope');
  const retry = byId('btn-retry-experiences');
  const list = byId('experiences-list-view');
  const editor = byId('experience-editor');
  const removal = byId('experience-removal');
  const text = byId('experience-text');
  const target = byId('experience-target');
  const exact = byId('experience-exact');
  const preview = byId('experience-preview');
  const formattedInput = byId('experience-formatted');
  const formatBtn = byId('btn-format-experience');
  const refine = byId('btn-refine-experience');
  const add = byId('btn-add-experience');
  const save = byId('btn-confirm-experience');
  const remove = byId('btn-confirm-experience-removal');
  const fromComposer = byId('btn-save-experience');
  const editorTitle = byId('experience-editor-title');
  const removalText = byId('experience-removal-text');

  let library;
  let endpoint;
  let resumeId;
  let draftLabel;
  let pending;
  let draft;
  let removing;
  let composerPrefill;
  let originalResumeWording = null;
  let formattedDraft = '';
  let formattedForKey = '';

  const noteKey = () => `${text.value.replace(/\s+/g, ' ').trim()}\0${target.value}`;
  const hasFreshFormatted = () => Boolean(formattedDraft.trim()) && formattedForKey === noteKey();

  function clearFormattedDraft() {
    formattedDraft = '';
    formattedForKey = '';
    formattedInput.value = '';
  }

  function announce(message = '', error = false) {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function show(view) {
    for (const section of [list, editor, removal]) section.hidden = section !== view;
    dialog.scrollTop = 0;
  }

  function updateControls() {
    list.inert = Boolean(pending);
    text.disabled = Boolean(pending);
    target.disabled = Boolean(pending);
    exact.disabled = Boolean(pending);
    formattedInput.disabled = Boolean(pending);
    formatBtn.disabled = Boolean(pending);
    add.disabled = !library?.targets.length;
    save.disabled = Boolean(pending) || !text.value.trim() || !target.value;
    const owner = library?.targets.find(({ key }) => key === target.value);
    const trimmed = text.value.replace(/\s+/g, ' ').trim();
    const showFormatted = Boolean(owner) && !exact.checked && hasFreshFormatted();
    const localWording = experienceResumeWording({
      text: trimmed, wordingMode: exact.checked ? 'exact' : 'polish',
    }, owner);
    byId('experience-wording').hidden = !text.value.trim();
    formattedInput.hidden = !showFormatted;
    preview.hidden = showFormatted;
    if (!showFormatted) {
      preview.textContent = !owner ? 'Choose a resume target to preview the wording.'
        : exact.checked ? localWording
        : localWording || 'Will be formatted into a resume bullet when you format or save.';
    }
    formatBtn.hidden = !owner || exact.checked;
    formatBtn.textContent = showFormatted ? 'Reformat' : 'Format for resume';
    refine.hidden = !owner || exact.checked;
    refine.disabled = Boolean(pending);
    remove.disabled = Boolean(pending);
    retry.disabled = Boolean(pending);
    dialog.setAttribute('aria-busy', String(Boolean(pending)));
  }

  function populateTargets(selected) {
    target.replaceChildren(new Option('Choose a resume target', ''), ...library.targets.map(({ key, label }) => new Option(label, key)));
    target.value = library.targets.some(({ key }) => key === selected) ? selected : '';
  }

  function edit(entry = {}, candidate = false, source = 'manual') {
    composerPrefill = source === 'chat' ? entry.text : '';
    draft = entry.id ? { [candidate ? 'candidateId' : 'id']: entry.id } : { source };
    editorTitle.textContent = candidate ? 'Review suggested experience' : entry.id ? 'Edit experience' : 'Add experience';
    text.value = entry.text || '';
    exact.checked = experienceWordingMode(entry) === 'exact';
    originalResumeWording = exact.checked && !entry.wordingMode ? text.value : null;
    populateTargets(entry.targetKey);
    if (typeof entry.formattedText === 'string' && entry.formattedText.trim() && target.value) {
      formattedDraft = entry.formattedText.trim();
      formattedForKey = noteKey();
      formattedInput.value = formattedDraft;
    } else {
      clearFormattedDraft();
    }
    announce();
    show(editor);
    updateControls();
    text.focus();
  }

  function confirmRemoval(entry) {
    removing = entry.id;
    removalText.textContent = entry.text;
    announce();
    show(removal);
    byId('btn-cancel-experience-removal').focus();
  }

  function displayEntries(entries, suggested = false) {
    const targets = new Map(library.targets.map((target) => [target.key, target]));
    return entries.map((entry) => {
      const item = document.createElement('li');
      item.className = 'experience-item';
      const description = document.createElement('p');
      description.className = 'experience-item-text';
      const target = targets.get(entry.targetKey);
      const wording = experienceResumeWording(entry, target);
      description.textContent = wording || entry.text;
      const provenance = document.createElement('p');
      provenance.className = 'field-hint';
      const label = target?.label;
      const repeatedText = ` · ${entry.text}`;
      const attribution = label?.endsWith(repeatedText) ? label.slice(0, -repeatedText.length) : label;
      provenance.textContent = [SOURCE_LABELS[entry.source] || 'Saved experience', attribution || 'Resume target needs review',
        ...(!wording ? ['Note only'] : [])].join(' · ');
      const actions = document.createElement('div');
      actions.className = 'experience-item-actions';
      if (suggested) {
        const review = button('Review', () => edit(entry, true), true);
        review.disabled = !library.targets.length;
        actions.append(review);
      } else {
        const editButton = button('Edit', () => edit(entry));
        editButton.disabled = !library.targets.length;
        actions.append(editButton, button('Remove', () => confirmRemoval(entry)));
      }
      item.append(description, provenance, actions);
      return item;
    });
  }

  function renderLibrary() {
    scope.textContent = library.master ? [draftLabel, `Master ${library.master}`].filter(Boolean).join(' · ') : '';
    const confirmed = byId('confirmed-experiences');
    const confirmedItems = displayEntries(library.entries);
    if (!confirmedItems.length) {
      const empty = document.createElement('li');
      empty.className = 'field-hint';
      empty.textContent = library.targets.length ? 'No saved experiences yet.' : 'No editable resume bullets are available.';
      confirmedItems.push(empty);
    }
    confirmed.replaceChildren(...confirmedItems);
    const candidates = library.candidates.toSorted((a, b) =>
      Number(b.source === 'commented-resume') - Number(a.source === 'commented-resume'));
    byId('experience-suggestions').hidden = !candidates.length;
    byId('suggested-experiences').replaceChildren(...displayEntries(candidates, true));
  }

  async function fetchLibrary(signal, change) {
    const options = { cache: 'no-store', credentials: 'omit', redirect: 'error', signal };
    if (change) Object.assign(options, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
    });
    const response = await fetch(endpoint, options);
    if (response.status === 409 && change) return null;
    const data = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (response.status === 404 && (typeof data?.error !== 'string' || data.error.startsWith('Route not found:'))) {
      throw new Error('Update and restart the companion to use the experience library.');
    }
    if (!response.ok) {
      const detail = response.status < 500 && typeof data?.error === 'string' ? data.error : '';
      throw new Error(detail || (change ? 'Could not save the experience library.' : 'Could not load the experience library.'));
    }
    if (!data || !Array.isArray(data.entries) || !Array.isArray(data.candidates) || !Array.isArray(data.targets)) {
      throw new Error('The companion returned an invalid experience library.');
    }
    return data;
  }

  async function runRequest(work, timeoutMs = 15_000) {
    if (pending) return;
    const request = new AbortController();
    pending = request;
    updateControls();
    try {
      await work(AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]));
    } catch (error) {
      if (!request.signal.aborted) {
        announce(error.name === 'TypeError' ? 'Could not reach the local companion.' : error.message, true);
        retry.hidden = Boolean(library);
      }
    } finally {
      if (pending === request) {
        pending = null;
        updateControls();
      }
    }
  }

  async function requestFormat(signal) {
    const response = await fetch(`${getServerUrl()}/api/experiences/format`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        master: library.master,
        ...(resumeId ? { resumeId } : {}),
        targetKey: target.value,
        text: text.value.trim(),
        ...(getAgentSettings?.() || {}),
      }),
    });
    const data = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (response.status === 404 && (typeof data?.error !== 'string' || data.error.startsWith('Route not found:'))) {
      throw new Error('Update and restart the companion to format experiences.');
    }
    if (!response.ok) {
      const detail = (response.status < 500 || response.status === 502) && typeof data?.error === 'string' ? data.error : '';
      throw new Error(detail || 'Could not format the experience.');
    }
    if (typeof data?.formatted !== 'string' || !data.formatted.trim()) {
      throw new Error('The companion returned invalid formatted wording.');
    }
    return data.formatted.trim();
  }

  function load() {
    retry.hidden = true;
    announce('Loading experiences…');
    return runRequest(async (signal) => {
      const result = await fetchLibrary(signal);
      if (signal.aborted) return;
      library = result;
      renderLibrary();
      const prefill = draft?.prefill;
      draft = null;
      if (prefill && library.targets.length) {
        edit({ text: prefill }, false, 'chat');
      } else {
        announce(prefill ? 'Choose a resume with editable experience targets.' : '');
        show(list);
      }
    }).then(() => {
      if (dialog.open && !editor.hidden) text.focus();
    });
  }

  async function saveWithLibrary(signal, change) {
    const result = await fetchLibrary(signal, {
      revision: library.revision, master: library.master, ...(resumeId ? { resumeId } : {}), ...change,
    });
    if (signal.aborted) return;
    if (result) {
      library = result;
      renderLibrary();
      show(list);
      announce(change.action === 'remove' ? 'Experience removed.' : 'Experience saved.');
      return;
    }
    const latest = await fetchLibrary(signal);
    if (signal.aborted) return;
    const masterChanged = library.master !== latest.master;
    library = latest;
    renderLibrary();
    if (change.action === 'remove' || masterChanged ||
        (change.id && !latest.entries.some(({ id }) => id === change.id)) ||
        (change.candidateId && !latest.candidates.some(({ id }) => id === change.candidateId))) {
      show(list);
      announce('The library changed. Review the latest entries before trying again.', true);
    } else {
      populateTargets(target.value);
      announce('The library changed. Review the selected resume target and confirm your changes again.', true);
    }
  }

  function applyChange(change) {
    announce(change.action === 'remove' ? 'Removing experience…' : 'Saving experience…');
    return runRequest((signal) => saveWithLibrary(signal, change));
  }

  function open(prefill = '') {
    library = null;
    draft = { prefill };
    scope.textContent = '';
    retry.hidden = true;
    show(null);
    dialog.returnValue = '';
    dialog.showModal();
    try {
      const url = new URL(`${getServerUrl()}/api/experiences`);
      const selected = getResumeScope();
      resumeId = selected.resumeId || '';
      draftLabel = selected.draftLabel || '';
      if (resumeId) url.searchParams.set('resumeId', resumeId);
      else if (selected.master) url.searchParams.set('master', selected.master);
      endpoint = url;
      void load();
    } catch {
      retry.hidden = true;
      announce('Check the companion URL in Advanced settings.', true);
    }
  }

  byId('btn-open-experiences').addEventListener('click', () => open());
  fromComposer.addEventListener('click', () => open(composer.value.trim()));
  dialog.addEventListener('close', () => {
    pending?.abort();
    pending = null;
    library = draft = null;
    removing = null;
    composerPrefill = '';
    originalResumeWording = null;
    clearFormattedDraft();
    text.value = '';
    preview.textContent = '';
    removalText.textContent = '';
    if (dialog.returnValue !== 'refine') onClose();
  });
  retry.addEventListener('click', load);
  add.addEventListener('click', () => edit());
  text.addEventListener('input', () => {
    if (originalResumeWording !== null) exact.checked = text.value === originalResumeWording;
    if (formattedForKey && formattedForKey !== noteKey()) clearFormattedDraft();
    updateControls();
  });
  target.addEventListener('change', () => {
    if (formattedForKey && formattedForKey !== noteKey()) clearFormattedDraft();
    updateControls();
  });
  formattedInput.addEventListener('input', () => {
    formattedDraft = formattedInput.value;
    updateControls();
  });
  exact.addEventListener('change', () => {
    originalResumeWording = null;
    updateControls();
  });
  formatBtn.addEventListener('click', () => {
    if (pending || !text.value.trim() || !target.value || exact.checked) return;
    announce('Formatting for resume…');
    void runRequest(async (signal) => {
      const key = noteKey();
      const formatted = await requestFormat(signal);
      if (signal.aborted) return;
      formattedDraft = formatted;
      formattedForKey = key;
      formattedInput.value = formatted;
      announce('Formatted for resume. Review and confirm to save.');
    }, 60_000).then(() => {
      if (dialog.open && !editor.hidden && !formattedInput.hidden) formattedInput.focus();
    });
  });
  refine.addEventListener('click', () => {
    const owner = library?.targets.find(({ key }) => key === target.value);
    const note = text.value.trim();
    if (!owner || !note || pending) return;
    const message = `Polish this note into a resume bullet for ${owner.label}, matching the surrounding bullets:\n\n${note}`;
    const previous = composer.value.trim();
    const keepPrevious = previous && previous !== note && previous !== composerPrefill;
    dialog.close('refine');
    if (!byId('resumes-view').hidden) byId('btn-resumes-back').click();
    composer.value = keepPrevious ? `${previous}\n\n${message}` : message;
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    composer.focus();
  });
  for (const id of ['btn-cancel-experience', 'btn-cancel-experience-removal']) {
    byId(id).addEventListener('click', () => {
      if (pending) return;
      announce();
      show(list);
      add.focus();
    });
  }
  editor.addEventListener('submit', (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const keepOriginal = originalResumeWording !== null && exact.checked;
    if (exact.checked) {
      void applyChange({
        action: 'save', ...draft, text: text.value.trim(), targetKey: target.value,
        ...(!keepOriginal && { wordingMode: 'exact' }),
      });
      return;
    }
    if (hasFreshFormatted()) {
      void applyChange({
        action: 'save', ...draft, text: text.value.trim(), targetKey: target.value,
        wordingMode: 'polish', formattedText: formattedDraft.trim(),
      });
      return;
    }
    announce('Formatting for resume…');
    void runRequest(async (signal) => {
      const key = noteKey();
      const formatted = await requestFormat(signal);
      if (signal.aborted) return;
      formattedDraft = formatted;
      formattedForKey = key;
      formattedInput.value = formatted;
      announce('Saving experience…');
      await saveWithLibrary(signal, {
        action: 'save', ...draft, text: text.value.trim(), targetKey: target.value,
        wordingMode: 'polish', formattedText: formatted,
      });
    }, 60_000);
  });
  removal.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!remove.disabled && removing) void applyChange({ action: 'remove', id: removing });
  });
}

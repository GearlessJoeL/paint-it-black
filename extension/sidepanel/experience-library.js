import { experienceResumeWording, experienceWordingMode } from '../shared/experience-wording.js';
import { companionFetch } from '../companion-client.js';

const SOURCE_LABELS = {
  'active-resume': 'Active resume',
  'commented-resume': 'Resume comment',
  chat: 'Chat',
  manual: 'Manually added',
};

const SECTION_TARGETS = [
  ['section:add', 'New section…'],
  ['section:replace', 'Replace a section…'],
  ['section:remove', 'Remove a section…'],
];
const OPEN_EDITABLE_DRAFT = 'Open the latest revision of an editable draft to change its sections.';

function button(label, onClick, primary = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-xs`;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

export function wireExperienceLibrary({
  getServerUrl, getResumeScope, getAgentSettings, composer, onClose, onCandidateStaged, onSectionConflict,
}) {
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
  const sectionHint = byId('experience-section-hint');
  const sectionTarget = byId('experience-section-target');
  const sectionTitle = byId('experience-section-title');
  const sectionBullets = byId('experience-section-bullets');
  const sectionImpact = byId('experience-section-impact');
  const exact = byId('experience-exact');
  const wording = byId('experience-wording');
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
  let resumeScope;
  let sectionList;
  let pending;
  let draft;
  let removing;
  let composerPrefill;
  let originalResumeWording = null;
  let formattedForKey = '';
  const sectionDrafts = new Map();

  const serverUrl = () => resumeScope?.serverUrl || getServerUrl();
  const noteText = () => text.value.replace(/\s+/g, ' ').trim();
  const noteKey = () => `${noteText()}\0${target.value}`;
  const adding = () => Boolean(draft && !draft.id && !draft.candidateId && draft.source);
  const canAdd = () => Boolean(library?.targets.length || sectionList?.editable);
  const sectionAction = () => adding() && SECTION_TARGETS.some(([value]) => value === target.value)
    ? target.value.slice('section:'.length) : '';
  const selectedSection = () => sectionList?.sections?.find(({ id }) => id === sectionTarget.value);
  const readBullets = (value) => value.split(/\r?\n/).map((line) => line.trim().replace(/^[-•]\s+/, '')).filter(Boolean);

  function clearFormattedDraft() {
    formattedForKey = '';
    formattedInput.value = '';
  }

  function invalidateFormattedDraft() {
    if (formattedForKey && formattedForKey !== noteKey()) {
      clearFormattedDraft();
      announce();
    }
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
    const busy = Boolean(pending);
    const note = noteText();
    const hasTarget = library?.targets.some(({ key }) => key === target.value);
    const action = sectionAction();
    const needsSection = Boolean(action && action !== 'add');
    const needsBullets = Boolean(action && action !== 'remove');
    const section = selectedSection();
    const sectionIsReady = sectionList?.editable && (!needsSection || section) &&
      (!needsBullets || (sectionTitle.value.trim() && readBullets(sectionBullets.value).length));
    const canFormat = Boolean(!action && note && hasTarget && !exact.checked);
    const showFormatted = canFormat && formattedForKey === noteKey();
    const hasWordingToSave = exact.checked || (showFormatted && Boolean(formattedInput.value.trim()));
    list.inert = busy;
    byId('experience-note-field').hidden = Boolean(action);
    text.disabled = busy || Boolean(action);
    target.disabled = busy;
    byId('experience-exact-field').hidden = Boolean(action);
    exact.disabled = busy || Boolean(action);
    formattedInput.disabled = busy;
    formatBtn.disabled = busy || !canFormat;
    add.disabled = !canAdd();
    save.disabled = busy || (action ? !sectionIsReady : !note || !hasTarget || !hasWordingToSave);
    save.textContent = action ? 'Preview section change' : 'Confirm and save';
    wording.hidden = Boolean(action) || !note;
    byId('experience-section-target-field').hidden = !needsSection;
    sectionTarget.disabled = busy || !needsSection;
    byId('experience-section-title-field').hidden = !needsBullets;
    byId('experience-section-bullets-field').hidden = !needsBullets;
    sectionTitle.disabled = busy || !needsBullets;
    sectionBullets.disabled = busy || !needsBullets;
    sectionHint.textContent = !adding() ? ''
      : !sectionList?.editable ? sectionList?.reason || OPEN_EDITABLE_DRAFT
      : action ? 'Section changes apply to this draft.'
      : !sectionList.sections.length ? 'This draft has no sections to replace or remove.' : '';
    sectionHint.hidden = !sectionHint.textContent;
    const impact = [
      action === 'remove' && section ? `Removing “${section.title}” deletes the heading and all its contents.` : '',
      needsSection && section?.appliedExperience ? `This also removes the applied experience “${section.appliedExperience}”.` : '',
    ].filter(Boolean).join('\n');
    if (sectionImpact.textContent !== impact) sectionImpact.textContent = impact;
    sectionImpact.hidden = !impact;
    formattedInput.hidden = !showFormatted;
    preview.hidden = showFormatted;
    if (!showFormatted) {
      preview.textContent = !hasTarget ? 'Choose a resume target.'
        : exact.checked ? note
        : 'Format your note, then review and edit the bullet before saving.';
    }
    formatBtn.hidden = !canFormat;
    formatBtn.textContent = showFormatted ? 'Reformat' : 'Format for resume';
    refine.hidden = !canFormat;
    refine.disabled = busy;
    remove.disabled = busy;
    retry.disabled = busy;
    dialog.setAttribute('aria-busy', String(busy));
  }

  function populateTargets(selected) {
    const actions = adding() ? SECTION_TARGETS.map(([value, label]) => {
      const option = new Option(label, value);
      option.disabled = !sectionList?.editable || (value !== 'section:add' && !sectionList.sections.length);
      return option;
    }) : [];
    const options = [...actions, ...library.targets.map(({ key, label }) => new Option(label, key))];
    target.replaceChildren(new Option('Choose a resume target', ''), ...options);
    target.value = options.some(({ value, disabled }) => value === selected && !disabled) ? selected : '';
    populateSectionFields();
  }

  function populateSectionFields() {
    const action = sectionAction();
    if (action && !sectionDrafts.has(action)) {
      sectionDrafts.set(action, {
        sectionId: '', title: '', titleEdited: false, bullets: action === 'add' ? readBullets(text.value).join(' ') : '',
      });
    }
    const fields = sectionDrafts.get(action);
    sectionTarget.replaceChildren(new Option('Choose a section', ''), ...(sectionList?.sections || []).map(
      ({ id, label }) => new Option(label, id),
    ));
    sectionTarget.value = fields?.sectionId || '';
    sectionTitle.value = fields?.title || '';
    sectionBullets.value = fields?.bullets || '';
  }

  function edit(entry = {}, candidate = false, source = 'manual') {
    sectionDrafts.clear();
    composerPrefill = source === 'chat' ? entry.text : '';
    draft = entry.id ? { [candidate ? 'candidateId' : 'id']: entry.id } : { source };
    editorTitle.textContent = candidate ? 'Review suggested experience' : entry.id ? 'Edit experience' : 'Add experience';
    text.value = entry.text || '';
    exact.checked = experienceWordingMode(entry) === 'exact';
    originalResumeWording = exact.checked && !entry.wordingMode ? text.value : null;
    populateTargets(entry.targetKey);
    if (typeof entry.formattedText === 'string' && entry.formattedText.trim() && target.value) {
      formattedForKey = noteKey();
      formattedInput.value = entry.formattedText.trim();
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
    scope.textContent = library.master ? [resumeScope.draftLabel, `Master ${library.master}`].filter(Boolean).join(' · ') : '';
    const confirmed = byId('confirmed-experiences');
    const confirmedItems = displayEntries(library.entries);
    if (!confirmedItems.length) {
      const empty = document.createElement('li');
      empty.className = 'field-hint';
      empty.textContent = canAdd()
        ? 'No saved experiences yet.'
        : sectionList?.reason || OPEN_EDITABLE_DRAFT;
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
    const response = await companionFetch(serverUrl(), endpoint, options);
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

  async function fetchSections(signal, body) {
    const response = await companionFetch(serverUrl(), `/api/resumes/${encodeURIComponent(resumeScope.resumeId)}/editor/sections`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (response.status === 404 && /route not found/i.test(data?.error || '')) {
      throw new Error('Update and restart the companion to edit resume sections.');
    }
    if (!response.ok) {
      throw Object.assign(new Error(data?.error || 'Could not load or preview resume sections.'), { code: data?.code });
    }
    return data;
  }

  async function loadSections(signal) {
    const { resumeId, draftVersion, sectionUnavailableReason } = resumeScope;
    if (!resumeId || !draftVersion) {
      return { editable: false, reason: sectionUnavailableReason || OPEN_EDITABLE_DRAFT };
    }
    try {
      const data = await fetchSections(signal, { action: 'list', version: draftVersion });
      if (typeof data?.editable !== 'boolean' || !Array.isArray(data.sections) ||
          (data.editable && (data.version !== draftVersion || !data.fingerprint))) {
        throw new Error('The companion returned an invalid resume section list.');
      }
      return data;
    } catch (error) {
      signal.throwIfAborted();
      return { editable: false, reason: error.message };
    }
  }

  function sameSectionDraft(current) {
    return Boolean(current && resumeScope && current.resumeId === resumeScope.resumeId &&
      (current.serverUrl || getServerUrl()) === serverUrl() && current.sessionToken === resumeScope.sessionToken);
  }

  async function refreshSectionSelection(signal) {
    for (const fields of sectionDrafts.values()) fields.sectionId = '';
    const current = await (onSectionConflict ? onSectionConflict(resumeScope) : getResumeScope());
    signal.throwIfAborted();
    if (sameSectionDraft(current)) {
      resumeScope = { ...resumeScope, ...current };
      sectionList = await loadSections(signal);
    } else {
      sectionList = { editable: false, reason: 'Reopen the experience library on the active draft to change its sections.' };
    }
    signal.throwIfAborted();
    populateTargets('');
    announce(sectionList.editable ? 'The draft changed. Choose the section action and target again.' : sectionList.reason, true);
  }

  function previewSectionChange(action) {
    const section = selectedSection();
    const change = {
      action, ...(action !== 'add' && { sectionId: section.id }),
      ...(action !== 'remove' && { title: sectionTitle.value.trim(), bullets: readBullets(sectionBullets.value) }),
    };
    announce('Rendering section preview…');
    return runRequest(async (signal) => {
      const current = getResumeScope();
      if (!sameSectionDraft(current) || current.draftVersion !== sectionList.version) {
        await refreshSectionSelection(signal);
        return;
      }
      let result;
      try {
        result = await fetchSections(signal, {
          action: 'preview', version: sectionList.version, fingerprint: sectionList.fingerprint, change,
        });
      } catch (error) {
        if (error.code === 'RESUME_REVIEW_EXISTS') {
          try {
            await onSectionConflict?.(resumeScope);
          } catch { /* Keep the pending-review error and the current form. */ }
          signal.throwIfAborted();
        }
        if (error.code !== 'RESUME_VERSION_CONFLICT') throw error;
        await refreshSectionSelection(signal);
        return;
      }
      signal.throwIfAborted();
      if (!result?.candidate?.id) throw new Error('The companion returned an invalid section preview.');
      if (await onCandidateStaged(result.candidate, resumeScope) === false) {
        await refreshSectionSelection(signal);
      }
    }, 60_000).then(() => {
      if (dialog.open && !editor.hidden && !target.value) target.focus();
    });
  }

  async function requestFormat(signal) {
    const response = await companionFetch(serverUrl(), '/api/experiences/format', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        master: library.master,
        ...(resumeScope.resumeId ? { resumeId: resumeScope.resumeId } : {}),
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
      const [result, sections] = await Promise.all([fetchLibrary(signal), loadSections(signal)]);
      if (signal.aborted) return;
      library = result;
      sectionList = sections;
      renderLibrary();
      const prefill = draft?.prefill;
      draft = null;
      if (prefill && canAdd()) {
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
      revision: library.revision, master: library.master,
      ...(resumeScope.resumeId ? { resumeId: resumeScope.resumeId } : {}), ...change,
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
      invalidateFormattedDraft();
      announce('The library changed. Review the selected resume target and confirm your changes again.', true);
    }
  }

  function applyChange(change) {
    announce(change.action === 'remove' ? 'Removing experience…' : 'Saving experience…');
    return runRequest((signal) => saveWithLibrary(signal, change));
  }

  function open(prefill = '') {
    library = null;
    sectionList = null;
    draft = { prefill };
    scope.textContent = '';
    retry.hidden = true;
    show(null);
    dialog.returnValue = '';
    dialog.showModal();
    try {
      const selected = getResumeScope();
      resumeScope = { ...selected, serverUrl: selected.serverUrl || getServerUrl() };
      const url = new URL('/api/experiences', serverUrl());
      if (selected.resumeId) url.searchParams.set('resumeId', selected.resumeId);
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
    library = draft = resumeScope = sectionList = null;
    sectionDrafts.clear();
    removing = null;
    composerPrefill = '';
    originalResumeWording = null;
    clearFormattedDraft();
    text.value = '';
    preview.textContent = '';
    removalText.textContent = '';
    if (dialog.returnValue !== 'refine' && dialog.returnValue !== 'section-review') onClose();
  });
  retry.addEventListener('click', load);
  add.addEventListener('click', () => edit());
  text.addEventListener('input', () => {
    if (originalResumeWording !== null) exact.checked = text.value === originalResumeWording;
    invalidateFormattedDraft();
    updateControls();
  });
  target.addEventListener('change', () => {
    invalidateFormattedDraft();
    populateSectionFields();
    updateControls();
  });
  sectionTarget.addEventListener('change', () => {
    const action = sectionAction();
    const fields = sectionDrafts.get(action);
    fields.sectionId = sectionTarget.value;
    if (action === 'replace' && !fields.titleEdited) {
      sectionTitle.value = fields.title = selectedSection()?.title || '';
    }
    updateControls();
  });
  sectionTitle.addEventListener('input', () => {
    const fields = sectionDrafts.get(sectionAction());
    fields.title = sectionTitle.value;
    fields.titleEdited = true;
    updateControls();
  });
  sectionBullets.addEventListener('input', () => {
    sectionDrafts.get(sectionAction()).bullets = sectionBullets.value;
    updateControls();
  });
  formattedInput.addEventListener('input', updateControls);
  exact.addEventListener('change', () => {
    originalResumeWording = null;
    updateControls();
  });
  formatBtn.addEventListener('click', () => {
    if (formatBtn.disabled) return;
    announce('Formatting for resume…');
    void runRequest(async (signal) => {
      const key = noteKey();
      const formatted = await requestFormat(signal);
      if (signal.aborted) return;
      formattedForKey = key;
      formattedInput.value = formatted;
      announce('Review or edit the bullet, then confirm to save.');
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
      if (pending) {
        if (id !== 'btn-cancel-experience' || !sectionAction()) return;
        pending.abort();
        pending = null;
      }
      announce();
      show(list);
      updateControls();
      add.focus();
    });
  }
  editor.addEventListener('submit', (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const action = sectionAction();
    if (action) {
      void previewSectionChange(action);
      return;
    }
    const keepOriginal = originalResumeWording !== null && exact.checked;
    if (exact.checked) {
      void applyChange({
        action: 'save', ...draft, text: text.value.trim(), targetKey: target.value,
        ...(!keepOriginal && { wordingMode: 'exact' }),
      });
      return;
    }
    void applyChange({
      action: 'save', ...draft, text: text.value.trim(), targetKey: target.value,
      wordingMode: 'polish', formattedText: formattedInput.value.trim(),
    });
  });
  removal.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!remove.disabled && removing) void applyChange({ action: 'remove', id: removing });
  });
}

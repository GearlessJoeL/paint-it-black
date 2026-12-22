import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { wireExperienceLibrary } from '../../extension/sidepanel/experience-library.js';

class Element {
  constructor() {
    this.value = '';
    this.listeners = new Map();
    this.children = [];
  }

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  dispatch(type) { this.listeners.get(type)({ preventDefault() {} }); }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  toggleAttribute() {}
  setAttribute() {}
  focus() {}
  showModal() { this.open = true; }
  close(result) {
    this.returnValue = result;
    this.open = false;
    this.dispatch('close');
  }
}

function mockSidePanel(t) {
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const previousDocument = globalThis.document;
  const previousOption = globalThis.Option;
  const previousChrome = globalThis.chrome;
  globalThis.document = { getElementById: getElement, createElement: () => new Element() };
  globalThis.Option = class Option {
    constructor(label, value) {
      this.label = label;
      this.value = value;
      this.disabled = false;
    }
  };
  globalThis.chrome = { storage: { session: { get: async (key) => ({ [key]: {
    origin: 'http://localhost:8787', protocolVersion: 1, apiMajor: 1, expiresAt: Date.now() + 60_000,
    token: `${Date.now()}.${'f'.repeat(24)}.${'f'.repeat(43)}`,
  } }) } } };
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousOption === undefined) delete globalThis.Option;
    else globalThis.Option = previousOption;
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
  });
  return getElement;
}

test('the experience editor saves only reviewed wording or explicitly chosen exact wording', async (t) => {
  const getElement = mockSidePanel(t);
  const library = {
    master: 'resume.tex',
    revision: '1',
    entries: [],
    candidates: [],
    targets: [{ key: 'role-a', label: 'Role A' }, { key: 'role-b', label: 'Role B' }],
  };
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    if (options.method === 'POST') posts.push({ pathname, body: JSON.parse(options.body) });
    return Response.json(pathname === '/api/experiences/format'
      ? { formatted: 'Helped automate reconciliation reports using Python.' }
      : library, { headers: { 'x-paint-it-black-api': '1' } });
  });
  wireExperienceLibrary({
    getServerUrl: () => 'http://localhost:8787',
    getResumeScope: () => ({ master: library.master }),
    getAgentSettings: () => ({ agentId: 'codex' }),
    composer: new Element(),
    onClose() {},
  });

  const note = getElement('experience-text');
  const target = getElement('experience-target');
  const format = getElement('btn-format-experience');
  const formatted = getElement('experience-formatted');
  const confirm = getElement('btn-confirm-experience');
  const exact = getElement('experience-exact');
  const editor = getElement('experience-editor');
  const enterNote = (value) => {
    note.value = value;
    note.dispatch('input');
  };
  const chooseTarget = (value) => {
    target.value = value;
    target.dispatch('change');
  };

  getElement('btn-open-experiences').dispatch('click');
  await setImmediate();
  getElement('btn-add-experience').dispatch('click');
  assert.ok(target.children.filter(({ value }) => value.startsWith('section:')).every(({ disabled }) => disabled));
  assert.match(getElement('experience-section-hint').textContent, /latest revision/);
  enterNote('i helped automate reconciliation reports with python');
  chooseTarget('role-a');
  assert.equal(confirm.disabled, true);
  editor.dispatch('submit');
  assert.deepEqual(posts, []);

  format.dispatch('click');
  await setImmediate();
  assert.equal(formatted.hidden, false);
  assert.equal(confirm.disabled, false);
  formatted.value = '';
  formatted.dispatch('input');
  assert.equal(formatted.hidden, false);
  assert.equal(confirm.disabled, true);
  editor.dispatch('submit');
  assert.deepEqual(posts.map(({ pathname }) => pathname), ['/api/experiences/format']);

  formatted.value = 'Helped automate reconciliation reporting with Python.';
  formatted.dispatch('input');
  assert.equal(confirm.disabled, false);
  chooseTarget('role-b');
  assert.equal(formatted.value, '');
  assert.equal(confirm.disabled, true);
  format.dispatch('click');
  await setImmediate();
  enterNote('i helped automate daily reconciliation reports with python');
  assert.equal(formatted.value, '');
  assert.equal(confirm.disabled, true);
  format.dispatch('click');
  await setImmediate();

  formatted.value = 'Helped automate daily reconciliation reporting with Python.';
  formatted.dispatch('input');
  editor.dispatch('submit');
  await setImmediate();
  assert.deepEqual(posts.at(-1), {
    pathname: '/api/experiences',
    body: {
      master: library.master, revision: library.revision, action: 'save', source: 'manual',
      text: note.value, targetKey: 'role-b', wordingMode: 'polish', formattedText: formatted.value,
    },
  });

  const beforeExact = posts.length;
  getElement('btn-add-experience').dispatch('click');
  enterNote('Supported reconciliation with Python.');
  chooseTarget('role-a');
  exact.checked = true;
  exact.dispatch('change');
  assert.equal(confirm.disabled, false);
  editor.dispatch('submit');
  await setImmediate();
  assert.deepEqual(posts.slice(beforeExact), [{
    pathname: '/api/experiences',
    body: {
      master: library.master, revision: library.revision, action: 'save', source: 'manual',
      text: note.value, targetKey: 'role-a', wordingMode: 'exact',
    },
  }]);
});

function sectionSidePanel(t, { targets = [], sections = [], replyToPreview, entries = [], candidates = [] } = {}) {
  const element = mockSidePanel(t);
  const location = { resumeId: 'draft-one', draftVersion: 2, serverUrl: 'http://localhost:8787', sessionToken: 'session-one' };
  const requests = [];
  const staged = [];
  let closeCount = 0;
  let scopeRefreshes = 0;
  const composer = new Element();
  const draftEditorRoute = '/api/resumes/draft-one/editor/sections';
  const reply = (data, status = 200) => Response.json(data, {
    status, headers: { 'x-paint-it-black-api': '1' },
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname !== draftEditorRoute) {
      return reply({ master: 'resume.tex', revision: '1', entries, candidates, targets });
    }
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.action === 'list') {
      return reply({ editable: true, version: body.version, fingerprint: `revision-${body.version}`, sections });
    }
    return replyToPreview?.(body, reply, location) || reply({ candidate: { id: 'preview-1' } });
  });
  wireExperienceLibrary({
    getServerUrl: () => location.serverUrl,
    getResumeScope: () => ({ ...location }),
    composer,
    onClose: () => { closeCount += 1; },
    onSectionConflict() {
      scopeRefreshes += 1;
      return { ...location };
    },
    onCandidateStaged: (candidate, scope) => {
      staged.push({ candidate, scope });
      element('experiences-dialog').close('section-review');
    },
  });
  const enter = (id, value, event = 'input') => {
    const control = element(id);
    control.value = value;
    control.dispatch(event);
  };
  return {
    element, composer, requests, staged, closeCount: () => closeCount, scopeRefreshes: () => scopeRefreshes,
    open: () => element('btn-open-experiences').dispatch('click'),
    enter,
    chooseAction: (action) => enter('experience-target', action, 'change'),
    chooseSection: (sectionId) => enter('experience-section-target', sectionId, 'change'),
    submit: () => element('experience-editor').dispatch('submit'),
  };
}

test('a sparse draft can add a section from a multiline chat note and hands the PDF to review', async (t) => {
  const ui = sectionSidePanel(t);
  ui.composer.value = '- Organized training\n• across three teams';
  ui.element('btn-save-experience').dispatch('click');
  await setImmediate();

  const controls = new Map(ui.element('experience-target').children.map((option) => [option.value, option]));
  assert.equal(ui.element('btn-add-experience').disabled, false);
  assert.equal(controls.get('section:add').disabled, false);
  assert.equal(controls.get('section:replace').disabled, true);
  assert.equal(controls.get('section:remove').disabled, true);
  ui.chooseAction('section:add');
  assert.equal(ui.element('experience-section-bullets').value, 'Organized training across three teams');
  assert.equal(ui.element('experience-text').disabled, true);
  assert.equal(ui.element('btn-confirm-experience').disabled, true);
  ui.enter('experience-section-title', 'Volunteer Work');
  ui.enter('experience-section-bullets', 'Organized training across three teams\n\n- Recruited volunteers');
  ui.submit();
  await setImmediate();

  assert.deepEqual(ui.requests, [
    { action: 'list', version: 2 },
    { action: 'preview', version: 2, fingerprint: 'revision-2', change: {
      action: 'add', title: 'Volunteer Work', bullets: ['Organized training across three teams', 'Recruited volunteers'],
    } },
  ]);
  assert.equal(ui.staged[0].candidate.id, 'preview-1');
  assert.equal(ui.staged[0].scope.draftVersion, 2);
  assert.equal(ui.closeCount(), 0);
});

test('replace and remove expose the selected heading and affected experience', async (t) => {
  const ui = sectionSidePanel(t, {
    sections: [{ id: 'ref', title: 'References', label: 'References', appliedExperience: 'An applied bullet.' }],
    targets: [{ key: 'role-a', label: 'Role A' }],
  });
  ui.open();
  await setImmediate();
  ui.element('btn-add-experience').dispatch('click');
  ui.chooseAction('section:replace');
  assert.equal(ui.element('btn-confirm-experience').disabled, true);
  ui.chooseSection('ref');
  assert.equal(ui.element('experience-section-title').value, 'References');
  assert.match(ui.element('experience-section-impact').textContent, /An applied bullet/);
  ui.enter('experience-section-bullets', 'Replacement wording');
  ui.element('btn-cancel-experience').dispatch('click');
  assert.deepEqual(ui.requests.map(({ action }) => action), ['list']);

  ui.element('btn-add-experience').dispatch('click');
  ui.chooseAction('section:remove');
  ui.chooseSection('ref');
  assert.equal(ui.element('experience-section-bullets').disabled, true);
  assert.match(ui.element('experience-section-impact').textContent, /Removing “References” deletes the heading and all its contents/);
  assert.equal(ui.element('btn-confirm-experience').disabled, false);
  ui.submit();
  await setImmediate();
  assert.deepEqual(ui.requests.at(-1).change, { action: 'remove', sectionId: 'ref' });
});

test('a stale version keeps typed replacement text and requires a fresh selection', async (t) => {
  const ui = sectionSidePanel(t, {
    sections: [{ id: 'projects', title: 'Projects', label: 'Projects' }],
    replyToPreview(body, reply, location) {
      if (body.version === 2) {
        location.draftVersion = 3;
        return reply({ error: 'The draft changed.', code: 'RESUME_VERSION_CONFLICT' }, 409);
      }
      return reply({ error: 'Review or discard the current candidate.', code: 'RESUME_REVIEW_EXISTS' }, 409);
    },
  });
  ui.open();
  await setImmediate();
  ui.element('btn-add-experience').dispatch('click');
  ui.chooseAction('section:replace');
  ui.chooseSection('projects');
  ui.enter('experience-section-title', 'Selected Projects');
  ui.enter('experience-section-bullets', 'New first bullet');
  ui.submit();
  await setImmediate();

  assert.deepEqual(ui.requests.at(-1), { action: 'list', version: 3 });
  assert.equal(ui.element('experience-target').value, '');
  assert.equal(ui.element('btn-confirm-experience').disabled, true);
  assert.match(ui.element('experiences-status').textContent, /Choose the section action and target again/);
  ui.chooseAction('section:replace');
  assert.equal(ui.element('experience-section-target').value, '');
  ui.chooseSection('projects');
  assert.equal(ui.element('experience-section-title').value, 'Selected Projects');
  assert.equal(ui.element('experience-section-bullets').value, 'New first bullet');
  ui.submit();
  await setImmediate();
  assert.equal(ui.requests.at(-1).version, 3);
  assert.equal(ui.element('experience-section-target').value, 'projects');
  assert.equal(ui.scopeRefreshes(), 2);
  assert.match(ui.element('experiences-status').textContent, /Review or discard the current candidate/);
});

test('canceling a section render ignores a late response', async (t) => {
  const response = Promise.withResolvers();
  const ui = sectionSidePanel(t, {
    replyToPreview(body, reply) {
      return response.promise.then(() => reply({ candidate: { id: 'late-preview' } }));
    },
  });
  ui.open();
  await setImmediate();
  ui.element('btn-add-experience').dispatch('click');
  ui.chooseAction('section:add');
  ui.enter('experience-section-title', 'Certifications');
  ui.enter('experience-section-bullets', 'Certification details');
  ui.submit();
  await setImmediate();
  assert.equal(ui.requests.at(-1).action, 'preview');
  ui.element('btn-cancel-experience').dispatch('click');
  response.resolve();
  await setImmediate();
  assert.equal(ui.element('experiences-list-view').hidden, false);
  assert.deepEqual(ui.staged, []);
});

test('the saved and suggested experience editors offer existing targets', async (t) => {
  const item = { id: 'existing', text: 'Existing bullet', targetKey: 'role-a' };
  const ui = sectionSidePanel(t, {
    targets: [{ key: 'role-a', label: 'Role A' }], entries: [item], candidates: [{ ...item, id: 'inferred' }],
  });
  ui.open();
  await setImmediate();
  for (const name of ['confirmed-experiences', 'suggested-experiences']) {
    ui.element(name).children[0].children.at(-1).children[0].dispatch('click');
    assert.deepEqual(ui.element('experience-target').children.map(({ value }) => value), ['', 'role-a']);
  }
});

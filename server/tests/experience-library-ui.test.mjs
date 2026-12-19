import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { wireExperienceLibrary } from '../../extension/sidepanel/experience-library.js';

class Element {
  constructor() {
    this.value = '';
    this.listeners = new Map();
  }

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  dispatch(type) { this.listeners.get(type)({ preventDefault() {} }); }
  replaceChildren() {}
  toggleAttribute() {}
  setAttribute() {}
  focus() {}
  showModal() { this.open = true; }
}

test('the experience editor saves only reviewed wording or explicitly chosen exact wording', async (t) => {
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const previousDocument = globalThis.document;
  const previousOption = globalThis.Option;
  const previousChrome = globalThis.chrome;
  globalThis.document = { getElementById: getElement, createElement: () => new Element() };
  globalThis.Option = class Option {};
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

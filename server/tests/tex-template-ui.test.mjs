import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createTexEditor } from '../../extension/preview/tex-editor.js';
import { RESUME_TEMPLATES, applyResumeTemplate } from '../../extension/shared/resume-templates.js';

const source = String.raw`\documentclass{article}
\begin{document}
\section{Experience}
\begin{itemize}
\item Prepared the workshop.
\end{itemize}
\end{document}
`;

class Element {
  value = '';
  dataset = {};
  children = [];
  addEventListener(type, fn) { this[type] = fn; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute() {}
  removeAttribute() {}
  toggleAttribute() {}
  focus() {}
  setRangeText(text, from, to) {
    this.value = this.value.slice(0, from) + text + this.value.slice(to);
  }
}

async function openEditor(t, { candidate, editable = true, latex = source, beforeRender } = {}) {
  const origin = 'http://127.0.0.1:8787';
  const session = { serverUrl: origin, result: { resumeId: 'workshop', activeVersion: 2, pageTarget: 2, candidate } };
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const records = { ['companionPairing:' + origin]: {
    origin, protocolVersion: 1, apiMajor: 1, expiresAt: Date.now() + 60_000,
    token: Date.now() + '.' + 'a'.repeat(24) + '.' + 'b'.repeat(43),
  } };
  const globals = {
    document: { getElementById: element, createElement: () => new Element() },
    window: { addEventListener() {}, confirm: () => false },
    Option: class { constructor(label, value) { this.value = value; this.label = label; } },
    chrome: { storage: { session: {
      get: async () => records, set: async (value) => Object.assign(records, value),
      remove: async (key) => delete records[key],
    } } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
  }
  const requests = [];
  const reply = (data) => Response.json(data, { headers: { 'x-paint-it-black-api': '1' } });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/pair/session')) return reply({});
    const body = JSON.parse(options.body);
    if (url.endsWith('/editor')) return reply({ latex, version: body.version || 2, fingerprint: 'base',
      hasExperience: true, editable });
    requests.push({ path: new URL(url).pathname, body });
    if (url.endsWith('/editor/render')) {
      await beforeRender?.();
      const id = String(requests.length);
      return reply({ pdfBase64: btoa('%PDF-'), candidate: { id }, renderId: id, canSave: true, pageCount: 1 });
    }
    return reply({ draft: { resumeId: 'workshop', activeVersion: 3 } });
  });
  const editor = createTexEditor({ onViewChange() {}, onCommit() {}, announce: assert.fail });
  editor.syncSession(session);
  element('btn-toggle-tex').click();
  await setImmediate();
  const template = element('tex-template');
  return {
    requests, editor, element, session, template, input: element('tex-source'), apply: element('btn-save-tex'),
    choose(id) { template.value = id; return template.change(); },
  };
}

test('template previews keep edits and experience choices, and only Apply publishes a revision', async (t) => {
  const { requests, editor, element, template, input, apply, choose } = await openEditor(t);
  assert.equal(template.value, 'original');
  assert.deepEqual(element('tex-rendercv-templates').children.map(({ value }) => value),
    RESUME_TEMPLATES.map(({ id }) => id));
  const edited = source.replace('Prepared', 'Led');
  input.value = edited;
  input.input();
  const experience = element('tex-disable-experience');
  experience.checked = true;
  experience.change();
  const rendering = choose('classic');
  assert.equal(apply.disabled, true);
  assert.equal(template.disabled, true);
  await rendering;
  assert.equal(template.disabled, false);
  assert.equal(template.value, 'classic');
  assert.equal(input.value, applyResumeTemplate(edited, 'classic'));
  assert.equal(requests[0].body.latex, input.value);
  assert.equal(requests[0].body.pageTarget, 2);
  assert.equal(requests[0].body.disableExperience, false);
  assert.equal(editor.currentPdf().stale, false);
  await choose('original');
  assert.equal(input.value, edited);
  assert.equal(requests[1].body.replacesId, '1');
  await choose('ink');
  assert.equal(apply.disabled, false);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(({ path }) => path === '/api/resumes/workshop/editor/render'));
  await apply.click();
  assert.deepEqual(requests[3], { path: '/api/resumes/workshop/candidate',
    body: { action: 'apply', candidateId: '3', pageTarget: 2 } });
  assert.equal(editor.hasDirtyBuffer(), false);
});

test('declining to replace a pending review leaves both the template and source unchanged', async (t) => {
  const latex = applyResumeTemplate(source, 'opal');
  const { requests, choose, template, input, editor } = await openEditor(t, { candidate: { id: 'existing' }, latex });
  await choose('harvard');
  assert.equal(template.value, 'opal');
  assert.equal(input.value, latex);
  assert.equal(editor.hasDirtyBuffer(), false);
  assert.deepEqual(requests, []);
});

test('template-only changes retain published experience and a round trip discards the pending review', async t => {
  const { requests, choose, editor, input, element, template, apply } = await openEditor(t);
  const checkbox = element('tex-disable-experience');
  assert.equal(checkbox.checked, false);
  await choose('opal');
  assert.equal(requests[0].body.disableExperience, false);
  assert.equal(checkbox.checked, true);
  await choose('harvard');
  assert.equal(requests[1].body.disableExperience, false);
  await choose('original');
  assert.equal(requests[2].body.action, 'discard');
  assert.equal(requests.length, 3);
  assert.equal(input.value, source);
  assert.equal(checkbox.checked, false);
  assert.equal(template.value, 'original');
  assert.equal(editor.hasDirtyBuffer(), false);
  assert.equal(editor.currentPdf(), null);
  assert.equal(apply.disabled, true);
});

test('discarding a style keeps unsaved wording and resets the picker to the saved template', async t => {
  const latex = applyResumeTemplate(source, 'ink');
  const { input, choose, template, editor, requests } = await openEditor(t, { latex });
  input.value = latex.replace('Prepared', 'Led');
  input.input();
  await choose('original');
  assert.equal(requests[0].body.disableExperience, true);
  assert.equal(input.value, source.replace('Prepared', 'Led'));
  await editor.discardCandidate();
  assert.equal(input.value, latex.replace('Prepared', 'Led'));
  assert.equal(template.value, 'ink');
  assert.equal(editor.currentPdf(), null);
  assert.equal(editor.hasDirtyBuffer(), true);
});

test('automatic experience preservation respects an explicit opt-out and stays off for manual edits', async t => {
  const { input, choose, element, requests } = await openEditor(t);
  await choose('harvard');
  const checkbox = element('tex-disable-experience');
  input.value = input.value.replace('Prepared', 'Led');
  input.input();
  assert.equal(checkbox.checked, false);
  checkbox.checked = true;
  checkbox.change();
  checkbox.checked = false;
  checkbox.change();
  await choose('ink');
  assert.equal(requests.at(-1).body.disableExperience, true);
});

test('a late template preview cannot replace another revision or enable Apply', async (t) => {
  const gate = Promise.withResolvers();
  const { choose, session, input, apply, template, editor } = await openEditor(t, { beforeRender: () => gate.promise });
  const pending = choose('moderncv');
  await setImmediate();
  assert.equal(editor.isMutationPending(), true);
  editor.syncSession({ ...session, viewingVersion: 1, result: { ...session.result, revisions: [{ version: 1, hasTex: true }] } });
  gate.resolve();
  await pending;
  await setImmediate();
  assert.equal(template.value, 'original');
  assert.equal(input.value, source);
  assert.equal(editor.currentPdf(), null);
  assert.equal(editor.isMutationPending(), false);
  assert.equal(apply.disabled, true);
  editor.setRestoring(true);
  assert.equal(template.disabled, true);
  editor.setRestoring(false);
  editor.syncSession(session);
  await setImmediate();
  assert.equal(template.value, 'moderncv');
  assert.equal(input.value, applyResumeTemplate(source, 'moderncv'));
  assert.equal(apply.disabled, true);
});

test('read-only drafts cannot start a template render', async (t) => {
  const { template, choose, requests, input } = await openEditor(t, { editable: false });
  assert.equal(template.disabled, true);
  await choose('classic');
  assert.equal(input.value, source);
  assert.deepEqual(requests, []);
});

test('switching styles protects handwritten changes to an existing template', async (t) => {
  const { element, input, choose, template, requests } = await openEditor(t, { latex: applyResumeTemplate(source, 'opal') });
  const changed = input.value.replace('% End Paint It Black template', '% Local edit\n% End Paint It Black template');
  input.value = changed;
  input.input();
  await choose('classic');
  assert.equal(input.value, changed);
  assert.equal(template.value, 'opal');
  assert.match(element('tex-status').textContent, /template block has been edited/i);
  assert.deepEqual(requests, []);
});

test('toolbar template gallery switches and previews styles directly in PDF view without opening TeX mode', async (t) => {
  const origin = 'http://127.0.0.1:8787';
  const session = { serverUrl: origin, result: { resumeId: 'workshop', activeVersion: 2, pageTarget: 2 } };
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const records = { ['companionPairing:' + origin]: {
    origin, protocolVersion: 1, apiMajor: 1, expiresAt: Date.now() + 60_000,
    token: Date.now() + '.' + 'a'.repeat(24) + '.' + 'b'.repeat(43),
  } };
  const globals = {
    document: { getElementById: element, createElement: () => new Element() },
    window: { addEventListener() {}, confirm: () => false },
    Option: class { constructor(label, value) { this.value = value; this.label = label; } },
    chrome: { storage: { session: {
      get: async () => records, set: async (value) => Object.assign(records, value),
      remove: async (key) => delete records[key],
    } } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    });
  }
  const requests = [];
  const reply = (data) => Response.json(data, { headers: { 'x-paint-it-black-api': '1' } });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/pair/session')) return reply({});
    const body = JSON.parse(options.body);
    if (url.endsWith('/editor')) return reply({ latex: source, version: 2, fingerprint: 'base', hasExperience: false, editable: true });
    requests.push({ path: new URL(url).pathname, body });
    if (url.endsWith('/editor/render')) {
      return reply({ pdfBase64: btoa('%PDF-'), candidate: { id: 'style-1' }, renderId: 'style-1', canSave: true, pageCount: 1 });
    }
    return reply({ draft: { resumeId: 'workshop', activeVersion: 3 } });
  });
  const editor = createTexEditor({ onViewChange() {}, onCommit() {}, announce: assert.fail });
  editor.syncSession(session);
  await setImmediate();
  assert.equal(editor.isOpen(), false);
  assert.equal(element('btn-template-picker').hidden, false);
  assert.equal(element('btn-template-picker').disabled, false);
  assert.equal(element('template-picker-label').textContent, 'Original');
  const gridCards = element('template-picker-grid').children;
  assert.equal(gridCards.length, RESUME_TEMPLATES.length);
  const classicIndex = RESUME_TEMPLATES.findIndex(({ id }) => id === 'classic');
  gridCards[classicIndex].click();
  await setImmediate();
  assert.equal(editor.isOpen(), false);
  assert.equal(element('tex-template').value, 'classic');
  assert.equal(element('template-picker-label').textContent, 'Classic');
  assert.equal(editor.currentPdf().templateId, 'classic');
  assert.equal(editor.currentPdf().templateName, 'Classic');
  assert.equal(requests[0].path, '/api/resumes/workshop/editor/render');
  await editor.saveBuffer();
  assert.deepEqual(requests[1], {
    path: '/api/resumes/workshop/candidate',
    body: { action: 'apply', candidateId: 'style-1', pageTarget: 2 },
  });
});

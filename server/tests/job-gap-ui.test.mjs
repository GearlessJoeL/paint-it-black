import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { wireJobGaps } from '../../extension/sidepanel/job-gaps.js';

class Element {
  children = [];
  listeners = {};
  addEventListener(name, fn) { this.listeners[name] = fn; }
  dispatch(name) { return this.listeners[name](); }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  toggleAttribute() {}
  removeAttribute() {}
  get innerHTML() { throw new Error('Render evidence as text only.'); }
}

function panel(t, handler) {
  const origin = 'http://localhost:8787';
  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const { document, chrome } = globalThis;
  globalThis.document = { getElementById: byId, createElement: () => new Element() };
  globalThis.chrome = { storage: { session: { get: async key => ({ [key]: {
    origin, protocolVersion: 1, apiMajor: 1, expiresAt: Date.now() + 60_000,
    token: Date.now() + '.' + 'f'.repeat(24) + '.' + 'f'.repeat(43),
  } }) } } };
  t.after(() => Object.assign(globalThis, { document, chrome }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const staged = [];
  const scope = { serverUrl: origin, resumeId: 'a'.repeat(64), draftVersion: 2, pageTarget: 1,
    jobDescription: 'English B2 required.', sessionToken: 1 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    let data = {};
    if (options.method === 'POST') {
      assert.equal(url, origin + '/api/resumes/' + scope.resumeId + '/editor/gaps');
      const body = JSON.parse(options.body);
      calls.push(body);
      data = await handler(body);
    }
    return Response.json(data, { headers: { 'x-paint-it-black-api': '1' } });
  });
  const { sync } = wireJobGaps({ getScope: () => scope.jobDescription ? { ...scope } : null,
    validateCapture: async () => true, onStaged: (candidate) => staged.push(candidate), refresh: async () => {} });
  async function scan() {
    sync();
    t.mock.timers.tick(400);
    await setImmediate();
  }
  const radio = (card, action) => byId('gap-items').children[card].children.at(-1).children
    .map(label => label.children[0]).find(input => input.value === action);
  return { scope, calls, staged, scan, byId, radio };
}

const finding = { label: 'Languages', kind: 'bullet', text: 'English B1.', evidence: 'English B1.',
  requirement: 'English B2 required.', listedValue: 'B1', requiredValue: 'B2', suggestion: 'soften',
  reason: 'B1 is below B2.' };

test('side panel defaults to Keep, previews only chosen changes and never sends TeX or calls Apply', async (t) => {
  const { scope, calls, staged, scan, byId, radio } = panel(t, ({ action }) => action === 'scan'
    ? { gaps: [{ ...finding, id: 'a' }, { ...finding, id: 'b', softened: true }], scanId: 'scan-1' }
    : { candidate: { resumeId: scope.resumeId, review: { kind: 'job-gaps' }, baseVersion: 2 } });
  await scan();
  await scan();
  assert.equal(calls.length, 1);
  byId('btn-job-gaps').dispatch('click');
  assert.equal(radio(0, 'keep').checked, true);
  assert.equal(radio(1, 'soften'), undefined);
  assert.equal(byId('gap-preview').disabled, true);
  radio(0, 'hide').dispatch('change');
  radio(0, 'keep').dispatch('change');
  assert.equal(byId('gap-preview').disabled, true);
  radio(0, 'soften').dispatch('change');
  assert.equal(byId('gap-preview').disabled, false);
  await byId('gap-preview').dispatch('click');
  assert.equal(staged.length, 1);
  assert.equal(byId('job-gaps-dialog').open, false);
  assert.deepEqual(calls, [
    { version: 2, pageTarget: 1, jobDescription: scope.jobDescription, action: 'scan' },
    { version: 2, pageTarget: 1, jobDescription: scope.jobDescription, action: 'preview', scanId: 'scan-1',
      changes: [{ id: 'a', action: 'soften' }] },
  ]);
});

test('a late scan or preview cannot leak evidence or attach to a different session', async (t) => {
  const old = Promise.withResolvers();
  const preview = Promise.withResolvers();
  const { scope, staged, scan, byId, radio } = panel(t, ({ action, jobDescription }) => {
    if (action === 'preview') return preview.promise;
    if (jobDescription.startsWith('English')) return old.promise;
    return { gaps: [{ ...finding, id: 'b' }], scanId: 'new' };
  });
  await scan();
  scope.jobDescription = '最低要求 英语 B2';
  await scan();
  old.resolve({ gaps: [], scanId: 'old' });
  await setImmediate();
  assert.equal(byId('gap-count').textContent, '扬长避短 · 1 项');
  byId('btn-job-gaps').dispatch('click');
  radio(0, 'hide').dispatch('change');
  const pending = byId('gap-preview').dispatch('click');
  await setImmediate();
  scope.jobDescription = '';
  await scan();
  preview.resolve({ candidate: { resumeId: scope.resumeId, review: { kind: 'job-gaps' }, baseVersion: 2 } });
  await pending;
  assert.equal(byId('btn-job-gaps').hidden, true);
  assert.equal(byId('job-gaps-dialog').open, false);
  assert.equal(byId('gap-items').children.length, 0);
  assert.deepEqual(staged, []);
});

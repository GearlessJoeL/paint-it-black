import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deletePreviousMaster, masterContext, masterLabel, readMasterContext, showMasterChange,
} from '../../extension/shared/master-change.js';

const origin = 'http://127.0.0.1:13456';
const active = { kind: 'master', id: 'a'.repeat(64), active: true, filename: 'resume.tex', importedAt: '2026-04-05T12:00:00Z' };
const previous = { ...active, id: 'b'.repeat(64), active: false, previous: true, canQuickDelete: true, importedAt: '2026-03-03T12:00:00Z' };
const earlier = { ...previous, id: 'c'.repeat(64), previous: false, canQuickDelete: false, draftCount: 2 };
const draft = { kind: 'draft', id: 'd'.repeat(64), masterId: earlier.id };
const items = [earlier, previous, active, draft];

test('a restored draft uses its own master ID even when every import has the same filename', () => {
  assert.equal(masterContext(items).previous, previous);
  assert.deepEqual(masterContext(items, draft.id), { active, previous: earlier, selected: draft });
  assert.equal(masterContext(items, earlier.id).previous, earlier);
  assert.equal(masterContext(items, active.id).previous, undefined);
  assert.equal(masterContext(items, 'missing').previous, undefined);
  assert.equal(masterContext([...items, { kind: 'draft', id: 'legacy' }], 'legacy').previous, undefined);
});

test('master labels distinguish imports by date and fall back to a readable filename', () => {
  assert.notEqual(masterLabel(active), masterLabel(previous));
  assert.equal(masterLabel({ ...active, updatedAt: previous.importedAt }), masterLabel(active));
  assert.equal(masterLabel({ filename: active.filename, updatedAt: previous.importedAt }), masterLabel(previous));
  assert.equal(masterLabel({ filename: active.filename, updatedAt: 'unknown' }), active.filename);
  assert.equal(masterLabel({ name: 'Original.pdf', filename: active.filename }), 'Original.pdf');
});

class Element extends EventTarget {
  children = [];
  textContent = '';
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this[key] = value; }
  focus() { document.activeElement = this; }
  showModal() { this.open = true; }
  close(value) {
    this.returnValue = value;
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
  remove() { document.body.children = document.body.children.filter((child) => child !== this); }
}

function fixture(t, reply = () => ({})) {
  const originals = { chrome: globalThis.chrome, document: globalThis.document };
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  globalThis.document = { body: new Element(), createElement: () => new Element() };
  globalThis.chrome = { storage: { session: { get: async (key) => ({ [key]: {
    origin, protocolVersion: 1, apiMajor: 1, expiresAt: Date.now() + 60_000,
    token: `${Date.now()}.${'f'.repeat(24)}.${'f'.repeat(43)}`,
  } }) } } };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    const headers = { 'x-paint-it-black-api': '1' };
    if (pathname === '/api/pair/session') return Response.json({}, { headers });
    requests.push({ path: pathname, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
    const { status = 200, data = { items } } = await reply();
    return Response.json(data, { status, headers });
  });
  return requests;
}

function openDialog(options, old = previous) {
  const result = showMasterChange(origin, { active, previous: old }, options);
  const [dialog] = document.body.children;
  assert.equal(dialog.open, true);
  const actions = dialog.children.find((node) => node.className === 'master-actions');
  const buttons = () => actions.children.map((button) => button.textContent);
  const click = (label) => actions.children.find((button) => button.textContent === label).onclick();
  return { dialog, actions, buttons, click, result };
}

test('a protected earlier import offers switch and keep without deleting the draft or preview', async (t) => {
  const requests = fixture(t);
  const context = await readMasterContext(origin, draft.id);
  assert.equal(context.previous.id, earlier.id);
  for (const [label, outcome] of [['Use updated master', 'switch'], ['Keep current draft', 'keep']]) {
    const { dialog, result, buttons, click } = openDialog({ job: 'Paper Hill' }, context.previous);
    assert.deepEqual(buttons(), ['Use updated master', 'Keep current draft']);
    assert.match(dialog.children.find((node) => node.className === 'master-note').textContent, /2 saved drafts/);
    click(label);
    assert.equal(await result, outcome);
    assert.equal(document.body.children.length, 0);
  }
  assert.deepEqual(requests.map(({ method, path }) => [method, path]), [['GET', '/api/resumes']]);
});

test('an unavailable catalog does not assume a previous master', async (t) => {
  const requests = fixture(t, () => ({ status: 503 }));
  await assert.rejects(readMasterContext(origin, draft.id), /Reconnect/);
  assert.equal(requests.length, 1);
  assert.equal(document.body.children.length, 0);
});

test('quick deletion rejects a protected, active, or stale target before sending a request', async (t) => {
  const requests = fixture(t);
  for (const context of [
    { active, previous: earlier }, { active, previous: { ...previous, active: true } },
    { active, previous: { ...previous, id: active.id } }, { active: earlier, previous },
  ]) await assert.rejects(deletePreviousMaster(origin, context), /saved work/);
  assert.equal(requests.length, 0);
});

test('setup requires an explicit confirmation and sends only the previous and active master IDs', async (t) => {
  const requests = fixture(t);
  const { dialog, click, result, buttons } = openDialog();
  click('Delete previous master');
  assert.deepEqual(buttons(), ['Cancel', 'Delete permanently']);
  assert.equal(document.activeElement.textContent, 'Cancel');
  assert.equal(requests.length, 0);
  const pending = click('Delete permanently');
  assert.equal(dialog.dispatchEvent(new Event('cancel', { cancelable: true })), false);
  await pending;
  assert.equal(await result, 'deleted');
  assert.equal(document.body.children.length, 0);
  assert.deepEqual(requests, [{ method: 'POST', path: `/api/resumes/${previous.id}/delete`, body: { previousMasterOf: active.id } }]);
});

test('cancelling confirmation or navigating away from the dialog never deletes anything', async (t) => {
  const requests = fixture(t);
  const setup = openDialog();
  setup.click('Delete previous master');
  setup.click('Cancel');
  assert.equal(document.activeElement.textContent, 'Delete previous master');
  setup.click('Keep previous master');
  assert.equal(await setup.result, 'keep');
  const dismissed = openDialog({ job: 'Paper Hill' });
  if (dismissed.dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dismissed.dialog.close();
  assert.equal(await dismissed.result, 'cancel');
  const controller = new AbortController();
  const job = openDialog({ signal: controller.signal, job: 'Paper Hill' });
  job.click('Delete previous master');
  controller.abort();
  assert.equal(await job.result, 'stale');
  assert.equal(document.body.children.length, 0);
  assert.equal(requests.length, 0);
});

test('a deletion conflict leaves the dialog open and lets the user keep the import', async (t) => {
  const requests = fixture(t, () => ({ status: 409, data: { error: 'A new draft depends on this master.' } }));
  const { dialog, actions, result, click } = openDialog();
  click('Delete previous master');
  await click('Delete permanently');
  assert.equal(dialog.open, true);
  assert.equal(dialog.children.find((node) => node.role === 'alert').textContent, 'A new draft depends on this master.');
  assert.ok(actions.children.every((button) => !button.disabled));
  click('Cancel');
  click('Keep previous master');
  assert.equal(await result, 'keep');
  assert.equal(requests.length, 1);
});

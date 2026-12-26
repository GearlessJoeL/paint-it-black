import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { DEFAULT_SETTINGS, normalizeServerUrl } from '../../extension/settings-store.js';
import * as identity from '../../extension/shared/job-identity.js';
import * as sessions from '../../extension/sidepanel/job-session-store.js';
import * as positions from '../../extension/sidepanel/resume-positions.js';
import * as i18n from '../../extension/shared/i18n.js';

// Run both the panel and its permission helper against the same isolated Chrome mock.
const readExtension = path => readFile(new URL('../../extension/' + path, import.meta.url), 'utf8');
const manifest = JSON.parse(await readExtension('manifest.json'));
const permissions = await readExtension('shared/job-permissions.js');
const source = await readExtension('sidepanel/sidepanel.js');
const panel = new vm.Script(permissions.replace(/^import \{[^}]*\} from '[^']+';$/gm, '').replace(/^export /gm, '') + '\n' +
  source.replace(/^import \{[^}]*\} from '[^']+';$/gm, '').replace(/^init\(\);$/m,
    '({ state, els, checkActiveJobTab, checkTabForNewJobPage, closeJobAccess, chooseJobAccess, consumePendingSelection });'));

const origin = 'https://jobs.intuit.com';
const posting = origin + '/job/-/-/27595/104435986688';
const description = 'Maintain the archive indexing service for Paper Hill.';
const element = () => ({
  open: false, value: '', classList: { toggle() {} }, querySelectorAll: () => [], setAttribute() {},
  showModal() { this.open = true; }, close() { this.open = false; }, focus() { this.focused = true; },
  addEventListener() {}, append() {}, replaceChildren() {},
});

function createPanel({ grant = () => true } = {}) {
  const tab = { id: 9, windowId: 4, active: true, url: posting, title: 'Backend Engineer' };
  const page = { accessible: false, documentId: 'job-document' };
  const requests = [], injections = [], local = {}, session = {};
  const timers = new Set();
  const granted = new Set();
  const chrome = {
    runtime: { getManifest: () => manifest },
    tabs: { get: async () => ({ ...tab }), query: async () => [{ ...tab }] },
    storage: {
      local: { get: async () => local, set: async data => Object.assign(local, structuredClone(data)) },
      session: { get: async () => session, remove: async key => delete session[key] },
    },
    permissions: {
      contains: async ({ origins }) => origins.every(pattern => granted.has(pattern)),
      async request({ origins }) {
        requests.push([...origins]);
        if (!await grant()) return false;
        origins.forEach(pattern => granted.add(pattern));
        return true;
      },
    },
    scripting: {
      async executeScript({ target, files }) {
        injections.push({ target: structuredClone(target), files: structuredClone(files) });
        if (!page.accessible && !granted.has(new URL(tab.url).origin + '/*')) throw new Error('No tab access');
        const result = files ? { url: tab.url, company: 'Paper Hill', jobTitle: tab.title,
          jobDescription: description, isJobPage: true, extractorSource: 'json-ld' } : tab.url;
        return [{ documentId: page.documentId, result }];
      },
    },
  };
  const context = {
    ...identity, ...sessions, ...positions, ...i18n, DEFAULT_SETTINGS, normalizeServerUrl, URL, crypto, chrome,
    navigator: { locks: { request: (_, fn) => fn() } }, window: { addEventListener() {} }, createApiModelPicker() {},
    document: { getElementById: element, createElement: element, querySelector: () => null },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
  };
  const handlers = panel.runInNewContext(context);
  Object.assign(context, {
    captureDigest: async () => 'job-digest', readJobSession: async () => null, renderChatThread() {},
    checkMasterSource: async () => {}, restoreCandidate: async () => {}, refreshActiveResume: async () => {},
    persistActiveSession: async () => {}, publishPreviewSession: async () => {}, recoverReviewActivity: async () => {},
  });
  const { state } = handlers;
  Object.assign(state, { initializing: false, hostWindowId: tab.windowId });
  return { ...handlers, tab, page, injections, requests, local, session,
    check: () => handlers.checkTabForNewJobPage(tab.id, state.navCheckSeq),
    refresh: () => handlers.checkActiveJobTab({ explicit: true }),
    async flush() {
      for (const fn of [...timers]) { timers.delete(fn); fn(); }
      await new Promise(setImmediate);
    },
  };
}

test('dismissing a prompt suppresses passive repeats and refresh offers access even with a toolbar grant', async () => {
  const p = createPanel();
  p.tab.url += '?utm_source=private-referral';
  await p.check();
  assert.equal(p.state.capture.status, 'parked');
  assert.equal(p.els.jobAccessDialog.open, true);
  assert.equal(p.els.jobAccessHost.textContent, 'jobs.intuit.com');
  p.closeJobAccess();
  await p.check();
  assert.equal(p.els.jobAccessDialog.open, false);
  p.state.gestureCaptureOrigins.set(p.tab.id, origin);
  await p.refresh();
  assert.equal(p.els.jobAccessDialog.open, true);
  assert.deepEqual(p.requests, []);
  assert.deepEqual(p.injections, []);
  assert.deepEqual(p.local, {});
});

test('ordinary browsing stays quiet and explicit Paste opens a focused editor without reading the page', async () => {
  const p = createPanel();
  p.tab.url = 'https://example.test/about';
  await p.check();
  assert.equal(p.els.jobAccessDialog.open, false);
  await p.refresh();
  assert.equal(p.els.jobAccessHost.textContent, 'example.test');
  await p.chooseJobAccess('paste');
  assert.equal(p.els.jobAccessDialog.open, false);
  assert.equal(p.state.capture.status, 'manual');
  assert.equal(p.state.manualJobTabUrl, p.tab.url);
  assert.equal(p.els.jobEditor.hidden, false);
  assert.equal(p.els.jdTextarea.focused, true);
  assert.deepEqual(p.requests, []);
  assert.deepEqual(p.injections, []);
});

test('Allow requests only the displayed host, remembers its origin and loads this job', async () => {
  const p = createPanel();
  await p.check();
  const pending = p.chooseJobAccess('allow');
  assert.deepEqual(p.requests, [[origin + '/*']]);
  await pending;
  await p.flush();
  assert.deepEqual(p.local, { customCareersOrigins: [origin] });
  assert.equal(p.els.jobAccessDialog.open, false);
  assert.equal(p.state.capture.status, 'ready');
  assert.equal(p.els.jdTextarea.value, description);
  await p.refresh();
  await p.flush();
  assert.equal(p.els.jobAccessDialog.open, false);
  assert.equal(p.injections.length, 2);
  assert.equal(p.requests.length, 1);
});

test('denial leaves Load once and Paste available without reading or remembering the page', async () => {
  const p = createPanel({ grant: () => false });
  await p.check();
  await p.chooseJobAccess('allow');
  await p.flush();
  assert.equal(p.els.jobAccessDialog.open, true);
  assert.match(p.els.jobAccessStatus.textContent, /off/i);
  assert.equal(p.els.btnLoadJobOnce.disabled, false);
  assert.equal(p.els.btnPasteJobManually.disabled, false);
  assert.deepEqual(p.local, {});
  assert.deepEqual(p.injections, []);
});

test('navigation while Chrome asks for permission prevents extraction on the new posting', async () => {
  const answer = Promise.withResolvers();
  const p = createPanel({ grant: () => answer.promise });
  await p.check();
  const pending = p.chooseJobAccess('allow');
  p.tab.url = origin + '/job/another-role';
  answer.resolve(true);
  await pending;
  await p.flush();
  assert.equal(p.els.jobAccessDialog.open, false);
  assert.deepEqual(p.injections, []);
});

test('Load once cancels a scheduled read if the active page changes before extraction', async () => {
  const p = createPanel();
  p.page.accessible = true;
  await p.check();
  await p.chooseJobAccess('once');
  p.tab.url = origin + '/job/another-role';
  await p.flush();
  assert.ok(p.injections.every(call => !call.files));
  assert.equal(p.els.jdTextarea.value, '');
});

for (const toolbar of [false, true]) {
  test('Load once pins extraction to this document ' + (toolbar ? 'after toolbar confirmation' : 'with activeTab'), async () => {
    const p = createPanel();
    p.page.accessible = !toolbar;
    await p.check();
    await p.chooseJobAccess('once');
    if (toolbar) {
      assert.equal(p.els.jobAccessDialog.open, true);
      assert.match(p.els.jobAccessStatus.textContent, /toolbar/i);
      assert.ok(p.injections.every(call => !call.files));
      p.page.accessible = true;
      p.session[sessions.pendingSelectionKey(p.tab.windowId)] = {
        tabId: p.tab.id, url: p.tab.url, capturedAt: Date.now(), text: '',
      };
      assert.equal(await p.consumePendingSelection(), true);
    }
    await p.flush();
    assert.equal(p.els.jobAccessDialog.open, false);
    assert.equal(p.state.capture.status, 'ready');
    assert.deepEqual(p.injections.filter(call => call.files), [{
      target: { tabId: p.tab.id, documentIds: [p.page.documentId] }, files: ['content/extract-jd.js'],
    }]);
    assert.equal(p.state.gestureCaptureOrigins.size, 0);
    assert.deepEqual(p.requests, []);
    assert.deepEqual(p.local, {});
  });
}

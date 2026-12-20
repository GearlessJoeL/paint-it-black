import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVIEW_ACTIVITY_KEY, acknowledgeReviewActivity, onPdfSaved, pendingReviewActivities,
  publishReviewActivity, reviewActivityForSession, reviewActivityText,
} from '../../extension/sidepanel/review-activity.js';

const preview = {
  ownerWindowId: 1, ownerSessionKey: 'owner', serverUrl: 'http://127.0.0.1:8787/',
  result: { resumeId: 'resume-a', pdfFilename: 'private.pdf', latex: 'private source' },
};
const panel = { hostWindowId: 1, previewOwnerId: 'owner', resumeServerUrl: 'http://127.0.0.1:8787',
  lastResult: { resumeId: 'resume-a' } };

function fakeChrome(t) {
  const saved = {};
  const listeners = new Set();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { locks: { request: (_, work) => work() } },
  });
  globalThis.chrome = {
    storage: { session: {
      get: async (key) => ({ [key]: saved[key] }), set: async (values) => Object.assign(saved, values),
    } },
    downloads: {
      onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      search: async () => [{ state: 'in_progress' }],
    },
  };
  t.after(() => {
    delete globalThis.chrome;
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  });
  return { saved, listeners, change(id, current) {
    for (const fn of listeners) fn({ id, state: { current } });
  } };
}

test('review commands are scoped to the matching panel, server and draft', async (t) => {
  const { saved } = fakeChrome(t);
  await publishReviewActivity(preview, 'discard', { candidateId: 'preview-a' });
  const event = saved[REVIEW_ACTIVITY_KEY];
  assert.deepEqual(reviewActivityForSession(event, panel), {
    action: 'discard', text: 'Discard preview', candidateId: 'preview-a', id: event.id,
  });
  for (const change of [{ previewOwnerId: 'different' }, { hostWindowId: 2 },
    { resumeServerUrl: 'http://127.0.0.1:1234' }, { lastResult: { resumeId: 'resume-b' } }]) {
    assert.equal(reviewActivityForSession(event, { ...panel, ...change }), null);
  }
  assert.doesNotMatch(JSON.stringify(saved), /private/);
});

test('a reopened panel can acknowledge only its own delivered actions', async (t) => {
  fakeChrome(t);
  await publishReviewActivity(preview, 'apply', { version: 2 });
  await publishReviewActivity({ ...preview, ownerWindowId: 2 }, 'saveTex', { version: 3 });
  await publishReviewActivity(preview, 'restore', { sourceVersion: 1, version: 4 });
  const entries = await pendingReviewActivities(panel);
  assert.deepEqual(entries.map(({ text }) => text), ['Apply changes · v2', 'Restore v1 as latest · v4']);
  for (const event of entries) await acknowledgeReviewActivity(event);
  assert.deepEqual(await pendingReviewActivities(panel), []);
  const [other] = await pendingReviewActivities({ ...panel, hostWindowId: 2 });
  assert.equal(other.text, 'Apply TeX changes · v3');
  assert.equal(reviewActivityText('saveAs', { version: 2 }), 'Save as PDF · v2');
  assert.equal(reviewActivityText('savePdf', { version: 2 }), 'Save PDF · v2');
});

test('pending commands are bounded and reject unrelated actions and unowned tabs', async (t) => {
  fakeChrome(t);
  for (let version = 1; version <= 41; version++) await publishReviewActivity(preview, 'saveAs', { version });
  await publishReviewActivity(preview, 'unrecognized');
  await publishReviewActivity({ ...preview, ownerSessionKey: '' }, 'saveAs', { version: 42 });
  const entries = await pendingReviewActivities(panel);
  assert.equal(entries.length, 40);
  assert.equal(entries[0].text, 'Save as PDF · v2');
  assert.equal(entries.at(-1).text, 'Save as PDF · v41');
});

test('download completion is recorded once, even if the completion event races the lookup', async (t) => {
  const { listeners, change } = fakeChrome(t);
  const saved = [];
  chrome.downloads.search = async () => [{ state: 'complete' }];
  onPdfSaved(1, () => saved.push(1));
  onPdfSaved(2, () => saved.push(2));
  change(1, 'complete');
  await new Promise(setImmediate);
  assert.deepEqual(saved, [1, 2]);
  assert.equal(listeners.size, 0);
});

test('interrupted, missing and unrelated downloads do not log successful saves', async (t) => {
  const { listeners, change } = fakeChrome(t);
  let count = 0;
  onPdfSaved(1, () => count++);
  change(2, 'complete');
  change(1, 'interrupted');
  chrome.downloads.search = async () => [];
  onPdfSaved(3, () => count++);
  await new Promise(setImmediate);
  assert.equal(count, 0);
  assert.equal(listeners.size, 0);
});

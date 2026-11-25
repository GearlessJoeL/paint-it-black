import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyResumeRevisionCommitToSessions,
  clearDeletedResumeFromSessions,
  readJobSession,
  readWindowSession,
  removeWindowSession,
  updatedResumeDraft,
  writeSidebarSession,
} from '../../extension/sidepanel/job-session-store.js';

function mockSessionStorage(t, initial = {}, maxEntries = Infinity) {
  let saved = structuredClone(initial);
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_name, callback) => callback() } },
  });
  globalThis.chrome = {
    storage: {
      session: {
        get: async (keys) => structuredClone(keys === null ? saved : Object.fromEntries(
          [keys].flat().filter((key) => key in saved).map((key) => [key, saved[key]]),
        )),
        set: async (data) => {
          const next = { ...saved, ...structuredClone(data) };
          if (Object.keys(next).length > maxEntries) throw new Error('Session storage quota exceeded');
          saved = next;
        },
        remove: async (keys) => {
          for (const key of [keys].flat()) delete saved[key];
        },
      },
    },
  };
  t.after(() => {
    delete globalThis.chrome;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  });
}

test('job records survive navigation, temporary resume retrieval, and closing the original window', async (t) => {
  const a = 'https://example.test/jobs?jobId=a';
  const b = 'https://example.test/jobs?jobId=b';
  const first = {
    jobSessionUrl: a, composerText: 'Unsent note', messages: [{ role: 'user', text: 'Can you shorten this?' }],
    resumeId: 'a-resume', lastResult: { resumeId: 'a-resume', activeVersion: 2 }, viewingVersion: 1,
  };
  const second = { jobSessionUrl: b, composerText: 'Different note', messages: [] };
  mockSessionStorage(t);
  await writeSidebarSession(10, first);
  await writeSidebarSession(10, second);
  assert.deepEqual(await readWindowSession(10), second);

  const retrieved = { jobSessionUrl: '', sessionUrl: a, resumeId: 'other-resume', viewingVersion: 1 };
  await writeSidebarSession(10, retrieved);
  assert.deepEqual(await readWindowSession(10), retrieved);
  assert.equal(await readWindowSession(11), null);
  await removeWindowSession(10);
  assert.equal(await readWindowSession(10), null);
  assert.deepEqual(await readJobSession(a), first);
  assert.deepEqual(await readJobSession(b), second);

  await clearDeletedResumeFromSessions('a-resume');
  const afterDelete = await readJobSession(a);
  assert.equal(afterDelete.lastResult, null);
  assert.equal(afterDelete.viewingVersion, null);
  assert.equal(afterDelete.composerText, 'Unsent note');
  assert.deepEqual(afterDelete.messages, first.messages);
  assert.deepEqual(await readJobSession(b), second);
});

test('storage pressure evicts older inactive jobs while keeping active window sessions', async (t) => {
  const a = 'https://example.test/job/a';
  const b = 'https://example.test/job/b';
  const c = 'https://example.test/job/c';
  const legacy = { sessionUrl: a, messages: [{ text: 'Conversation from the previous extension' }] };
  mockSessionStorage(t, { activeSidebarSession: legacy }, 5);
  assert.deepEqual(await readWindowSession(10), legacy);
  await writeSidebarSession(10, { jobSessionUrl: a });
  await writeSidebarSession(10, { jobSessionUrl: b });
  await writeSidebarSession(11, { jobSessionUrl: c });
  assert.equal(await readJobSession(a), null);
  assert.equal((await readWindowSession(10)).jobSessionUrl, b);
  assert.equal((await readWindowSession(11)).jobSessionUrl, c);
});

const serverUrl = 'http://127.0.0.1:8787';
const resumeId = 'saved-tailored-draft';
const draft = (activeVersion, versions, updatedAt) => ({
  resumeId, activeVersion, updatedAt, revisions: versions.map((version) => ({ version })),
});

test('a Viewer save updates matching cached sessions without changing chat or historical selection', async (t) => {
  const job = 'https://example.test/job/one';
  const result = draft(2, [1, 2], '2026-11-25T20:00:00Z');
  const matching = {
    resumeId,
    resumeServerUrl: serverUrl,
    lastResult: result,
    previewOwnerId: 'viewer-owner',
    sessionKey: 'chat-evidence',
    viewingVersion: 2,
    messages: [{ role: 'assistant', text: 'Original draft', result }],
    composerText: 'Unsent feedback',
  };
  const otherResume = { ...matching, resumeId: 'other', lastResult: { ...result, resumeId: 'other' } };
  const otherServer = { ...matching, resumeServerUrl: 'http://127.0.0.1:9888' };
  mockSessionStorage(t);
  await writeSidebarSession(10, { ...matching, jobSessionUrl: job });
  await writeSidebarSession(10, otherResume);
  await writeSidebarSession(11, { ...matching, viewingVersion: 1 });
  await writeSidebarSession(12, otherServer);

  const saved = draft(3, [1, 2, 3], '2026-11-25T20:10:00Z');
  await applyResumeRevisionCommitToSessions({ serverUrl: serverUrl + '/', resumeId, result: saved, nonce: 790 });
  await applyResumeRevisionCommitToSessions({ serverUrl, resumeId, result: saved, nonce: 791 });
  await applyResumeRevisionCommitToSessions({ serverUrl, resumeId, result, nonce: 792 });

  assert.deepEqual(await readJobSession(job), {
    ...matching, jobSessionUrl: job, lastResult: saved, viewingVersion: 3,
  });
  assert.deepEqual(await readWindowSession(10), otherResume);
  assert.deepEqual(await readWindowSession(11), { ...matching, lastResult: saved, viewingVersion: 1 });
  assert.deepEqual(await readWindowSession(12), otherServer);

  // A queued composer save must carry the canonical draft forward.
  await writeSidebarSession(11, { ...matching, viewingVersion: 1, composerText: 'More feedback' });
  assert.deepEqual(await readWindowSession(11), {
    ...matching, lastResult: saved, viewingVersion: 1, composerText: 'More feedback',
  });
});

test('a refresh can observe a restore at the same snapshot count without accepting stale save events', () => {
  const time = '2026-11-25T20:00:00Z';
  const previous = draft(3, [1, 2, 3], time);
  const session = { resumeId, resumeServerUrl: serverUrl, lastResult: previous, viewingVersion: 3 };
  const restored = draft(1, [1, 2, 3], '2026-11-25T20:01:00Z');
  const update = { serverUrl, resumeId, result: restored };

  assert.deepEqual(updatedResumeDraft(session, update, { refresh: true }), {
    lastResult: restored, viewingVersion: 1,
  });
  assert.deepEqual(updatedResumeDraft({ ...session, viewingVersion: 2 }, update, { refresh: true }), {
    lastResult: restored, viewingVersion: 2,
  });
  assert.equal(updatedResumeDraft(session, update), null);
  assert.equal(updatedResumeDraft(
    { ...session, lastResult: restored },
    { serverUrl, resumeId, result: previous },
    { refresh: true },
  ), null);
});

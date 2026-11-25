import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearDeletedResumeFromSessions,
  readJobSession,
  readWindowSession,
  removeWindowSession,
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

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getSavedFolder,
  requestFolderPermission,
  writePdfToFolder,
} from '../../extension/sidepanel/folder-store.js';

function mockIndexedDb(t, { openBehavior = 'success', storedHandle = null } = {}) {
  const originalIndexedDb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open() {
        const req = {};
        queueMicrotask(() => {
          if (openBehavior === 'blocked') {
            req.onblocked?.();
            return;
          }
          if (openBehavior === 'hang') return;
          req.result = {
            close() {},
            objectStoreNames: { contains: () => true },
            transaction() {
              const tx = {
                objectStore() {
                  return {
                    get() {
                      const getReq = {};
                      queueMicrotask(() => {
                        getReq.result = storedHandle;
                        getReq.onsuccess?.();
                        tx.oncomplete?.();
                      });
                      return getReq;
                    },
                  };
                },
              };
              return tx;
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    },
  });
  t.after(() => {
    if (originalIndexedDb) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDb);
    else delete globalThis.indexedDB;
  });
}

test('getSavedFolder returns folder handle and permission when responsive', async (t) => {
  const handle = {
    name: 'Resumes',
    queryPermission: async () => 'granted',
  };
  mockIndexedDb(t, { storedHandle: handle });
  const saved = await getSavedFolder({ timeoutMs: 50 });
  assert.deepEqual(saved, { name: 'Resumes', handle, permission: 'granted' });
});

test('getSavedFolder returns null when handle.queryPermission hangs', async (t) => {
  const handle = {
    name: 'Files',
    queryPermission: () => new Promise(() => {}),
  };
  mockIndexedDb(t, { storedHandle: handle });
  const saved = await getSavedFolder({ timeoutMs: 25 });
  assert.equal(saved, null);
});

test('getSavedFolder returns null when indexedDB.open is blocked or hangs', async (t) => {
  mockIndexedDb(t, { openBehavior: 'blocked' });
  assert.equal(await getSavedFolder({ timeoutMs: 50 }), null);

  mockIndexedDb(t, { openBehavior: 'hang' });
  assert.equal(await getSavedFolder({ timeoutMs: 25 }), null);
});

test('requestFolderPermission and writePdfToFolder do not hang when queryPermission hangs', async (t) => {
  let requested = false;
  const handle = {
    name: 'Files',
    queryPermission: () => new Promise(() => {}),
    requestPermission: async () => {
      requested = true;
      return 'denied';
    },
  };
  assert.equal(await requestFolderPermission(handle, { timeoutMs: 25 }), 'denied');
  assert.equal(requested, true);

  await assert.rejects(
    writePdfToFolder(handle, 'resume.pdf', new ArrayBuffer(4), { timeoutMs: 25 }),
    (err) => err?.code === 'PERMISSION_REQUIRED',
  );
});

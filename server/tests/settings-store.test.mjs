import assert from 'node:assert/strict';
import test from 'node:test';
import { readSettings, saveSettings } from '../../extension/settings-store.js';

function mockSettings(t, initial) {
  let stored = initial;
  let unlocked = Promise.resolve();
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        request(name, callback) {
          assert.equal(name, 'paint-it-black-settings');
          const result = unlocked.then(callback);
          unlocked = result.catch(() => {});
          return result;
        },
      },
    },
  });
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ settings: structuredClone(stored) }),
        set: async ({ settings }) => { stored = structuredClone(settings); },
      },
    },
  };
  t.after(() => {
    delete globalThis.chrome;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
    else delete globalThis.navigator;
  });
}

test('quick and advanced changes merge with stored preferences when saved together', async (t) => {
  mockSettings(t, { setupComplete: true, agentId: 'codex', autoSaveAs: false });
  await Promise.all([
    saveSettings({ model: 'live-model', effort: 'high' }),
    saveSettings({ fastMode: false, serverUrl: 'http://localhost:9000' }),
  ]);

  const saved = await readSettings();
  assert.equal(saved.model, 'live-model');
  assert.equal(saved.effort, 'high');
  assert.equal(saved.fastMode, false);
  assert.equal(saved.serverUrl, 'http://localhost:9000');
  assert.equal(saved.autoSaveAs, false);
  assert.equal(saved.setupComplete, true);
});

test('legacy API models survive CLI changes and reset when a different provider is saved', async (t) => {
  mockSettings(t, { agentId: 'api', model: 'old-api-model' });
  const legacy = await readSettings();
  assert.equal(legacy.customModel, 'old-api-model');
  assert.equal(legacy.model, '');

  await saveSettings({ agentId: 'codex', model: 'cli-model' });
  const saved = await saveSettings({ apiProvider: 'openrouter', apiKey: '', apiBaseUrl: '' });
  assert.equal(saved.customModel, '');
  assert.equal(saved.model, 'cli-model');
  assert.equal(saved.apiProvider, 'openrouter');

  const imported = await saveSettings({ agentId: 'api', apiProvider: 'openai', customModel: 'new-api-model', model: '' });
  assert.equal(imported.customModel, 'new-api-model');
});

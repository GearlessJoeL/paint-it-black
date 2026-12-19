import assert from 'node:assert/strict';
import test from 'node:test';
import { getHostedApiSettings, getLocalApiSettings, readSettings, saveSettings } from '../../extension/settings-store.js';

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

test('switching between hosted API and Local URL restores each connection', async (t) => {
  const hosted = {
    apiProvider: 'openrouter', apiKey: 'hosted-key', apiBaseUrl: 'https://api.example.test/v1', customModel: 'hosted-model',
  };
  const local = {
    apiProvider: 'local', apiKey: 'local-key', apiBaseUrl: 'http://127.0.0.1:1234/v1', customModel: 'local-model',
  };
  mockSettings(t, { agentId: 'api', ...hosted });

  const firstUse = await saveSettings({ apiProvider: 'local' });
  assert.deepEqual(getLocalApiSettings(firstUse), { apiProvider: 'local', apiKey: '', apiBaseUrl: '', customModel: '' });
  assert.deepEqual(firstUse.hostedApi, hosted);

  await saveSettings(local);
  const switchedToHosted = await saveSettings({ apiProvider: 'openrouter' });
  assert.deepEqual(getHostedApiSettings(switchedToHosted), hosted);
  assert.deepEqual(switchedToHosted.localApi, local);
  assert.equal('hostedApi' in switchedToHosted, false);

  const switchedToLocal = await saveSettings({ apiProvider: 'local' });
  assert.deepEqual(getLocalApiSettings(switchedToLocal), local);
  assert.deepEqual(getHostedApiSettings(switchedToLocal), hosted);
  assert.equal('localApi' in switchedToLocal, false);
});

test('hosted preferences can be saved while a legacy Local URL remains active', async (t) => {
  mockSettings(t, {
    agentId: 'api', apiProvider: 'local', apiKey: 'local-key', apiBaseUrl: 'http://127.0.0.1:11434', model: 'legacy-local-model',
  });
  assert.deepEqual(getHostedApiSettings(await readSettings()), { apiProvider: 'openai', apiKey: '', apiBaseUrl: '', customModel: '' });

  await Promise.all([
    saveSettings({ apiBaseUrl: 'http://127.0.0.1:1234/v1' }),
    saveSettings({ hostedApi: { apiProvider: 'gemini', apiKey: 'hosted-key', apiBaseUrl: '', customModel: '' }, fastMode: false }),
  ]);
  const saved = await readSettings();
  assert.equal(saved.agentId, 'api');
  assert.equal(saved.apiProvider, 'local');
  assert.equal(saved.fastMode, false);
  assert.deepEqual(getLocalApiSettings(saved), {
    apiProvider: 'local', apiKey: '', apiBaseUrl: 'http://127.0.0.1:1234/v1', customModel: 'legacy-local-model',
  });
  assert.deepEqual(getHostedApiSettings(saved), { apiProvider: 'gemini', apiKey: 'hosted-key', apiBaseUrl: '', customModel: '' });
});

test('changing a provider endpoint origin clears a stored key while changing its path preserves it', async (t) => {
  mockSettings(t, { agentId: 'api', apiProvider: 'openai', apiKey: 'current-key', apiBaseUrl: 'https://one.example.test/v1' });
  assert.equal((await saveSettings({ apiBaseUrl: 'https://one.example.test/proxy/v1' })).apiKey, 'current-key');
  assert.equal((await saveSettings({ apiBaseUrl: 'https://two.example.test/v1', apiKey: 'current-key' })).apiKey, '');
  assert.equal((await saveSettings({ apiKey: 'new-destination-key' })).apiKey, 'new-destination-key');
});

test('switching to a different hosted provider never restores another connection’s credentials', async (t) => {
  mockSettings(t, {
    agentId: 'api', apiProvider: 'local', apiKey: 'local-key', apiBaseUrl: 'http://127.0.0.1:1234/v1', customModel: 'local-model',
    hostedApi: { apiProvider: 'openrouter', apiKey: 'old-hosted-key', apiBaseUrl: 'https://api.example.test/v1', customModel: 'old-model' },
  });
  const saved = await saveSettings({ apiProvider: 'anthropic', apiKey: 'new-hosted-key' });
  assert.deepEqual(getHostedApiSettings(saved), {
    apiProvider: 'anthropic', apiKey: 'new-hosted-key', apiBaseUrl: '', customModel: '',
  });
  assert.equal(getLocalApiSettings(saved).apiKey, 'local-key');
});

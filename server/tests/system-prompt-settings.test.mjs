import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import * as upload from '../../extension/resume-upload.js';
import * as settings from '../../extension/settings-store.js';
import * as route from '../../extension/shared/backend-route.js';
import * as i18n from '../../extension/shared/i18n.js';
import * as prompt from '../../extension/shared/system-prompt.js';
import * as models from '../../extension/sidepanel/model-options.js';
import { requestImportPreview } from '../../extension/setup/template-picker.js';

// Use the real forms and event handlers with isolated DOM and Chrome storage.
async function script(path) {
  const source = await readFile(new URL('../../extension/' + path, import.meta.url), 'utf8');
  return source.replace(/^import \{[^}]*\} from '[^']+';$/gm, '');
}
const setup = new vm.Script('(async () => {\n' + (await script('setup/setup.js'))
  .replace(/^connect\(\);$/m, 'return { state, els, finishImport };') + '\n})()');
const sidepanel = new vm.Script((await script('sidepanel/sidepanel.js'))
  .replace(/^init\(\);$/m, 'wireEvents(); els;'));

function element() {
  const handlers = {};
  return {
    value: '', checked: false, dataset: {}, files: [], options: [], elements: [], classList: { toggle() {} },
    setAttribute() {}, setCustomValidity() {}, scrollIntoView() {}, focus() {},
    replaceChildren(...children) { this.options = children; },
    addEventListener(type, handler) { handlers[type] = handler; },
    fire(type) { return handlers[type]({ preventDefault() {} }); },
    close() { this.open = false; },
  };
}

const page = {
  ...settings, ...i18n, ...prompt, ...route, ...models, ...upload, URL, crypto, AbortSignal,
  document: { getElementById: element, querySelectorAll: () => [], querySelector: () => null },
  window: { location: { hash: '' }, addEventListener() {} },
  Option: class { constructor(label, value) { this.value = value; } },
  createApiModelPicker: () => ({ value: '', setValue(value) { this.value = value; }, setModels() {} }),
  wireJobBoardPermission() {},
};

function setupTabs(initialPrompt = '') {
  let saved = settings.settingsWithDefaults({ systemPrompt: initialPrompt, effort: '' });
  const listeners = [];
  const requests = [];
  return {
    get saved() { return saved; },
    requests,
    async open() {
      const { els, state, finishImport } = await setup.runInNewContext({
        ...page, requestImportPreview, MASTER_CHANGED_KEY: 'masterChanged', readMasterContext: async () => ({}),
        chrome: { storage: {
          local: { get: async () => ({ settings: saved }) },
          session: { async set() {} },
          onChanged: { addListener(fn) { listeners.push(fn); } },
        } },
        async saveSettings(patch) {
          saved = settings.settingsWithDefaults({ ...saved, ...patch });
          for (const listener of listeners) listener({ settings: { newValue: saved } }, 'local');
          return saved;
        },
        createTemplatePicker: () => ({ selected() {}, setFormat() {} }),
        createOriginalPdfLinks: () => ({ clear() {} }),
        pdfTabUrl: () => 'https://example.test/preview',
        async companionFetch(origin, path, { body }) {
          requests.push({ path, body: JSON.parse(body) });
          return Response.json({ reviewId: 'sample', pages: 1 });
        },
      });
      state.ready = true;
      return {
        els, prompt: els['system-prompt'],
        type(value) { this.prompt.value = value; this.prompt.fire('input'); },
        save: () => els['setup-form'].fire('submit'),
        activate: () => finishImport(true),
      };
    },
  };
}

test('an untouched Setup tab adopts a saved prompt and cannot revert it with an unrelated save', async () => {
  const tabs = setupTabs();
  const first = await tabs.open();
  const second = await tabs.open();
  first.type('Use concise sentences.');
  await first.save();
  assert.equal(second.prompt.value, tabs.saved.systemPrompt);
  assert.equal(second.els['save-settings'].disabled, true);
  second.els['setting-fast-mode'].checked = false;
  await second.save();
  assert.equal(tabs.saved.fastMode, false);
  assert.equal(tabs.saved.systemPrompt, 'Use concise sentences.');
  first.els['reset-system-prompt'].fire('click');
  await first.save();
  assert.equal(second.prompt.value, prompt.DEFAULT_SYSTEM_PROMPT);
  assert.equal(second.els['save-settings'].disabled, true);
});

test('another tab saving its prompt preserves a local unsaved draft', async () => {
  const tabs = setupTabs();
  const first = await tabs.open();
  const second = await tabs.open();
  second.type('Prefer sentence case.');
  first.type('Prefer title case.');
  await first.save();
  assert.equal(second.prompt.value, 'Prefer sentence case.');
  assert.match(second.els['system-prompt-meta'].textContent, /unsaved/);
  await second.save();
  assert.equal(tabs.saved.systemPrompt, 'Prefer sentence case.');
});

test('typing while a save is pending keeps the next edit unsaved', async () => {
  const tabs = setupTabs();
  const tab = await tabs.open();
  tab.type('First draft.');
  const pending = tab.save();
  tab.type('Second draft.');
  await pending;
  assert.equal(tabs.saved.systemPrompt, 'First draft.');
  assert.equal(tab.prompt.value, 'Second draft.');
  assert.equal(tab.els['save-status'].textContent, i18n.t('setup.unsavedChanges'));
  assert.equal(tab.els['save-settings'].disabled, false);
});

test('an import preview neither sends the prompt nor replays an old prompt at activation', async () => {
  const tabs = setupTabs('Older style.');
  const tab = await tabs.open();
  tab.els['resume-file'].files = [new File(['Sample'], 'sample.tex')];
  await tab.els.import.fire('click');
  assert.equal(tabs.requests[0].path, '/api/setup/resume');
  assert.equal('systemPrompt' in tabs.requests[0].body, false);
  tab.type('Newer style.');
  await tab.save();
  await tab.activate();
  assert.equal(tabs.saved.setupComplete, true);
  assert.equal(tabs.saved.systemPrompt, 'Newer style.');
  assert.equal(tab.prompt.value, 'Newer style.');
  assert.equal(tab.els['save-settings'].disabled, true);
});

test('Edit opens the prompt editor without closing the panel’s unsaved backend settings', async () => {
  const event = { addListener() {} };
  let opened;
  const els = sidepanel.runInNewContext({
    ...page, HTMLDialogElement: class {}, HTMLButtonElement: class {},
    wireExperienceLibrary() {}, wireJobGaps() {}, wireResumeLibrary() {},
    chrome: {
      runtime: { getURL: path => 'chrome-extension://example/' + path, onMessage: event },
      storage: { onChanged: event }, permissions: { onAdded: event, onRemoved: event },
      tabs: { onActivated: event, onUpdated: event, onRemoved: event,
        query: async () => [], create: async ({ url }) => { opened = url; } },
    },
  });
  els.settingsDialog.open = true;
  els.agentSelect.value = 'local';
  els.localOnlyInference.checked = true;
  await els.btnEditSystemPrompt.fire('click');
  assert.equal(opened, 'chrome-extension://example/setup/setup.html#system-prompt-block');
  assert.equal(els.settingsDialog.open, true);
  assert.equal(els.agentSelect.value, 'local');
  assert.equal(els.localOnlyInference.checked, true);
});

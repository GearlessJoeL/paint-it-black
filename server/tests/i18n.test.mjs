import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DEFAULT_SETTINGS, normalizeLanguageSetting, settingsWithDefaults } from '../../extension/settings-store.js';
import { MESSAGES, TEMPLATE_DESCRIPTIONS_ZH } from '../../extension/shared/i18n-messages.js';
import {
  applyI18n,
  getLanguage,
  isZh,
  normalizeLanguage,
  setLanguage,
  t,
  tLang,
  translateEffortLabel,
  translateTemplateDescription,
} from '../../extension/shared/i18n.js';
import { describeBackendRoute } from '../../extension/shared/backend-route.js';
import { RESUME_TEMPLATES } from '../../extension/shared/resume-templates.js';
import { reviewActivityText } from '../../extension/sidepanel/review-activity.js';
import { getCliEffortOptions, getCliModelHint } from '../../extension/sidepanel/model-options.js';

const readExtension = (rel) => readFile(new URL(`../../extension/${rel}`, import.meta.url), 'utf8');

test('settings default to English and normalize Chinese language tags', () => {
  assert.equal(DEFAULT_SETTINGS.language, 'en');
  assert.equal(normalizeLanguageSetting(undefined), 'en');
  assert.equal(normalizeLanguageSetting('en'), 'en');
  assert.equal(normalizeLanguageSetting('zh'), 'zh-CN');
  assert.equal(normalizeLanguageSetting('zh-CN'), 'zh-CN');
  assert.equal(normalizeLanguageSetting('zh-Hans'), 'zh-CN');
  assert.equal(settingsWithDefaults({}).language, 'en');
  assert.equal(settingsWithDefaults({ language: 'zh-CN' }).language, 'zh-CN');
  assert.equal(settingsWithDefaults({ language: 'zh' }).language, 'zh-CN');
  assert.equal(normalizeLanguage('fr'), 'en');
});

test('en and zh-CN translation tables have exact key and placeholder parity', () => {
  const enKeys = Object.keys(MESSAGES.en).sort();
  const zhKeys = Object.keys(MESSAGES['zh-CN']).sort();
  assert.deepEqual(zhKeys, enKeys);

  const placeholders = (text) => new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  for (const key of enKeys) {
    assert.ok(MESSAGES.en[key].length > 0, `Empty en value for ${key}`);
    assert.ok(MESSAGES['zh-CN'][key].length > 0, `Empty zh-CN value for ${key}`);
    const enVars = placeholders(MESSAGES.en[key]);
    const zhVars = placeholders(MESSAGES['zh-CN'][key]);
    for (const v of zhVars) {
      assert.ok(enVars.has(v), `Unexpected placeholder {${v}} in zh-CN for ${key}`);
    }
    for (const v of enVars) {
      if (v === 'unit') continue; // Chinese does not require English singular/plural unit variables
      assert.ok(zhVars.has(v), `Missing placeholder {${v}} in zh-CN for ${key}`);
    }
  }

  for (const template of RESUME_TEMPLATES) {
    assert.ok(TEMPLATE_DESCRIPTIONS_ZH[template.id], `Missing Chinese description for template ${template.id}`);
  }
});

test('every data-i18n attribute in extension HTML files maps to a valid translation key', async () => {
  const htmlFiles = [
    'sidepanel/sidepanel.html',
    'setup/setup.html',
    'preview/preview.html',
    'preview/pdf-tab.html',
  ];
  const attrRe = /data-i18n(?:-(?:placeholder|title|aria-label|label))?="([^"]+)"/g;
  for (const file of htmlFiles) {
    const html = await readExtension(file);
    let count = 0;
    for (const match of html.matchAll(attrRe)) {
      count += 1;
      const key = match[1];
      assert.ok(Object.hasOwn(MESSAGES.en, key), `Missing en key "${key}" referenced in ${file}`);
      assert.ok(Object.hasOwn(MESSAGES['zh-CN'], key), `Missing zh-CN key "${key}" referenced in ${file}`);
    }
    assert.ok(count > 0, `Expected data-i18n attributes in ${file}`);
  }
});

test('sidepanel header and setup page include the 文/EN language icon and switch controls', async () => {
  const sidepanelHtml = await readExtension('sidepanel/sidepanel.html');
  const headerMatch = sidepanelHtml.match(/<div class="header-actions">([\s\S]*?)<\/div>/);
  assert.ok(headerMatch, 'Expected .header-actions in sidepanel.html');
  assert.match(headerMatch[1], /id="btn-toggle-language"/);
  assert.match(headerMatch[1], /id="btn-open-settings"/);
  assert.match(headerMatch[1], /class="lang-icon"/);

  const setupHtml = await readExtension('setup/setup.html');
  assert.match(setupHtml, /id="btn-setup-lang-toggle"/);
  assert.match(setupHtml, /id="btn-pref-lang-en"/);
  assert.match(setupHtml, /id="btn-pref-lang-zh"/);
  assert.match(setupHtml, /class="lang-icon"/);
});

test('switching language updates dynamic modules and DOM attributes, then restores English', (tCtx) => {
  tCtx.after(() => setLanguage('en', { silent: true }));

  setLanguage('zh-CN');
  assert.equal(getLanguage(), 'zh-CN');
  assert.equal(isZh(), true);
  assert.equal(t('sp.generateResume'), '生成定制简历');
  assert.equal(tLang('en', 'sp.generateResume'), 'Generate Resume');
  assert.equal(translateEffortLabel('low'), '低（最快）');
  assert.equal(translateTemplateDescription('classic', 'fallback'), '蓝色章节标题配细横线');
  assert.equal(reviewActivityText('apply', { version: 2 }), '应用修改 · v2');
  assert.match(describeBackendRoute({ agentId: 'codex' }).label, /云端/);
  assert.equal(getCliEffortOptions({ models: [{ id: 'm', isDefault: true, efforts: ['low'] }] }, 'm').options[0].label, '自动（CLI 默认）');
  assert.match(getCliModelHint({ id: 'codex', modelsSource: 'live' }), /已从 Codex 加载模型列表/);

  const makeEl = (dataset) => {
    const attrs = new Map();
    return {
      dataset,
      textContent: '',
      placeholder: '',
      title: '',
      setAttribute(name, val) { attrs.set(name, val); },
      getAttribute(name) { return attrs.get(name); },
    };
  };
  const labelEl = makeEl({ i18n: 'common.language' });
  const inputEl = makeEl({ i18nPlaceholder: 'sp.chatPlaceholder' });
  const btnEl = makeEl({ i18nTitle: 'sp.settings', i18nAriaLabel: 'sp.settings' });
  const optgroupEl = makeEl({ i18nLabel: 'preview.rendercvStyles' });
  const root = {
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return [labelEl];
      if (selector === '[data-i18n-placeholder]') return [inputEl];
      if (selector === '[data-i18n-title]') return [btnEl];
      if (selector === '[data-i18n-aria-label]') return [btnEl];
      if (selector === '[data-i18n-label]') return [optgroupEl];
      return [];
    },
  };
  applyI18n(root, 'zh-CN');
  assert.equal(labelEl.textContent, '语言');
  assert.equal(inputEl.placeholder, '提问，或描述你想修改的简历内容…');
  assert.equal(btnEl.title, '设置');
  assert.equal(btnEl.getAttribute('aria-label'), '设置');
  assert.equal(optgroupEl.getAttribute('label'), 'RenderCV 样式');

  setLanguage('en');
  assert.equal(getLanguage(), 'en');
  assert.equal(isZh(), false);
  assert.equal(t('sp.generateResume'), 'Generate Resume');
});

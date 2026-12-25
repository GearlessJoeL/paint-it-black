import { MESSAGES, TEMPLATE_DESCRIPTIONS_ZH } from './i18n-messages.js';

export const DEFAULT_LANGUAGE = 'en';
export const SUPPORTED_LANGUAGES = ['en', 'zh-CN'];

let currentLanguage = DEFAULT_LANGUAGE;
const listeners = new Set();

export function normalizeLanguage(value) {
  const raw = String(value || '').trim().toLowerCase();
  return raw === 'zh' || raw === 'zh-cn' || raw.startsWith('zh-') ? 'zh-CN' : DEFAULT_LANGUAGE;
}

export function getLanguage() {
  return currentLanguage;
}

export function isZh(lang = currentLanguage) {
  return normalizeLanguage(lang) === 'zh-CN';
}

export function setLanguage(lang, { silent = false } = {}) {
  const next = normalizeLanguage(lang);
  const changed = next !== currentLanguage;
  currentLanguage = next;
  if (typeof document !== 'undefined' && document?.documentElement) {
    document.documentElement.lang = next;
  }
  if (changed && !silent) {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber errors so other UI regions still update.
      }
    }
  }
  return next;
}

export function onLanguageChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function tLang(lang, key, params) {
  const normalized = normalizeLanguage(lang);
  const dict = MESSAGES[normalized] || MESSAGES.en;
  let template = Object.hasOwn(dict, key) ? dict[key] : MESSAGES.en[key];
  if (typeof template !== 'string') return key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, name) => (params[name] ?? ''));
}

export function t(key, params) {
  return tLang(currentLanguage, key, params);
}

export function formatDateLocale(lang = currentLanguage) {
  return isZh(lang) ? 'zh-CN' : undefined;
}

export function translateTemplateDescription(id, fallback = '', lang = currentLanguage) {
  if (isZh(lang) && Object.hasOwn(TEMPLATE_DESCRIPTIONS_ZH, id)) {
    return TEMPLATE_DESCRIPTIONS_ZH[id];
  }
  return fallback;
}

export function translateApiProviderLabel(provider, fallback = '', lang = currentLanguage) {
  if (provider === 'local') return tLang(lang, 'provider.local');
  return fallback || provider;
}

export function translateEffortLabel(effort, lang = currentLanguage) {
  const key = `effort.${effort}`;
  const table = MESSAGES[normalizeLanguage(lang)] || MESSAGES.en;
  return Object.hasOwn(table, key) ? table[key] : (MESSAGES.en[key] || effort);
}

export function applyI18n(root = typeof document !== 'undefined' ? document : null, lang = currentLanguage) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const normalized = normalizeLanguage(lang);
  if (typeof document !== 'undefined' && root === document && document.documentElement) {
    document.documentElement.lang = normalized;
  }
  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.textContent = tLang(normalized, el.dataset.i18n);
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = tLang(normalized, el.dataset.i18nPlaceholder);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    el.title = tLang(normalized, el.dataset.i18nTitle);
  }
  for (const el of root.querySelectorAll('[data-i18n-aria-label]')) {
    el.setAttribute('aria-label', tLang(normalized, el.dataset.i18nAriaLabel));
  }
  for (const el of root.querySelectorAll('[data-i18n-label]')) {
    el.setAttribute('label', tLang(normalized, el.dataset.i18nLabel));
  }
}

export async function initLanguageFromStorage() {
  try {
    const { settings } = await chrome.storage.local.get('settings');
    return setLanguage(settings?.language, { silent: true });
  } catch {
    return setLanguage(DEFAULT_LANGUAGE, { silent: true });
  }
}

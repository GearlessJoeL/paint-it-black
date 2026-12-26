import { onLanguageChange, t } from './i18n.js';

const CUSTOM_CAREERS_SCOPE = 'https://*/*';
export const CUSTOM_CAREERS_ORIGINS_KEY = 'customCareersOrigins';

export function jobBoardHosts(manifest = chrome.runtime.getManifest()) {
  return (manifest.optional_host_permissions || []).filter((pattern) => pattern !== CUSTOM_CAREERS_SCOPE);
}

function httpsPage(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname && !url.hostname.includes('*') &&
      !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

const ACCOUNT_ROUTES = new Set([
  'auth', 'oauth', 'oauth2', 'sso', 'login', 'logout', 'signin', 'signout', 'signup', 'register',
  'password', 'resetpassword', 'dashboard', 'settings', 'apply', 'candidatehome', 'candidateportal',
  'account', 'accounts', 'profile', 'profiles', 'application', 'applications', 'resume', 'resumes',
  'myaccount', 'myprofile', 'myapplications', 'myjobs', 'savedjobs', 'jobalerts',
]);

// A hint for offering capture, never a permission check. Ignore query strings
// and fragments so tracking parameters and redirect targets cannot trigger it.
export function looksLikeJobUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/\\\s]/i.test(value)) return false;
  const url = httpsPage(value);
  if (!url) return false;
  let parts;
  try {
    parts = url.pathname.split('/').map((part) => decodeURIComponent(part).toLowerCase()
      .replace(/\.(?:aspx?|html?|php)$/, '').replace(/[-_]/g, ''));
  } catch {
    return false;
  }
  const host = url.hostname.split('.')[0];
  if (ACCOUNT_ROUTES.has(host) || parts.some((part) => ACCOUNT_ROUTES.has(part))) return false;
  return /^(?:jobs?|careers?)$/.test(host) ||
    parts.some((part) => /^(?:jobs?|careers?|job(?:details?|descriptions?|postings?|openings?|view)|openings|vacancies)$/.test(part));
}

function hostPattern(hostname, patterns) {
  return patterns.find((pattern) => {
    const host = pattern.slice('https://'.length, -'/*'.length);
    if (!host.startsWith('*.')) return hostname === host;
    const suffix = host.slice(2);
    return hostname === suffix || hostname.endsWith('.' + suffix);
  }) || '';
}

export function jobBoardPattern(value, patterns = jobBoardHosts()) {
  const url = httpsPage(value);
  if (!url || (url.hostname === 'www.linkedin.com' && !/^\/jobs(?:\/|$)/i.test(url.pathname))) return '';
  return hostPattern(url.hostname, patterns);
}

export function customCareersSite(value, patterns = jobBoardHosts()) {
  const url = httpsPage(value);
  if (!url || hostPattern(url.hostname, patterns)) return null;
  return {
    origin: url.origin,
    host: url.host,
    hostname: url.hostname,
    pattern: `https://${url.hostname}/*`,
  };
}

async function approvedOrigins() {
  const record = (await chrome.storage.local.get(CUSTOM_CAREERS_ORIGINS_KEY))[CUSTOM_CAREERS_ORIGINS_KEY];
  return Array.isArray(record) ? record : [];
}

export async function customCareersSiteAllowed(site) {
  if (!site || !(await approvedOrigins()).includes(site.origin)) return false;
  return chrome.permissions.contains({ origins: [site.pattern] });
}

export async function allowCustomCareersSite(site) {
  // The caller invokes this directly from the permission button click.
  if (!await chrome.permissions.request({ origins: [site.pattern] })) return false;
  return navigator.locks.request(CUSTOM_CAREERS_ORIGINS_KEY, async () => {
    if (!await chrome.permissions.contains({ origins: [site.pattern] })) return false;
    const origins = await approvedOrigins();
    if (!origins.includes(site.origin)) {
      await chrome.storage.local.set({ [CUSTOM_CAREERS_ORIGINS_KEY]: [...origins, site.origin] });
    }
    return true;
  });
}

export async function removeCustomCareersSite(site) {
  await navigator.locks.request(CUSTOM_CAREERS_ORIGINS_KEY, async () => {
    const origins = (await approvedOrigins()).filter((origin) => origin !== site.origin);
    await chrome.storage.local.set({ [CUSTOM_CAREERS_ORIGINS_KEY]: origins });
    if (!origins.some((origin) => httpsPage(origin)?.hostname === site.hostname)) {
      await chrome.permissions.remove({ origins: [site.pattern] });
    }
  });
}

export function wireJobBoardPermission(button, status, onChanged = () => {}) {
  const origins = jobBoardHosts();
  let allowed = false;
  const render = () => {
    button.textContent = allowed ? t('jobPerm.removeBoards') : t('jobPerm.allowBoards');
    status.textContent = allowed ? t('jobPerm.boardsAllowed') : t('jobPerm.boardsOff');
  };
  const refresh = async () => {
    allowed = await chrome.permissions.contains({ origins });
    button.disabled = false;
    render();
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (allowed) await chrome.permissions.remove({ origins });
      else await chrome.permissions.request({ origins });
      await refresh();
    } catch {
      button.disabled = false;
      status.textContent = t('jobPerm.boardsError');
    }
  });
  const handleChange = ({ origins: changed = [] }) => {
    if (!changed.some((origin) => origins.includes(origin))) return;
    void refresh().catch(() => {});
    onChanged();
  };
  chrome.permissions.onAdded.addListener(handleChange);
  chrome.permissions.onRemoved.addListener(handleChange);
  onLanguageChange(() => { if (!button.disabled) render(); });
  void refresh().catch(() => {});
}

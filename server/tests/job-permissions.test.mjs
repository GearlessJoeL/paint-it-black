import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import {
  CUSTOM_CAREERS_ORIGINS_KEY, allowCustomCareersSite, customCareersSite,
  customCareersSiteAllowed, jobBoardHosts, jobBoardPattern, looksLikeJobUrl, removeCustomCareersSite,
} from '../../extension/shared/job-permissions.js';

const manifest = JSON.parse(await fs.readFile(new URL('../../extension/manifest.json', import.meta.url)));
const jobBoards = jobBoardHosts(manifest);

test('passive prompts recognize careers hosts and job paths without Chrome access', () => {
  for (const url of [
    'https://jobs.intuit.com/job/-/-/27595/104435986688',
    'https://careers.example.test/',
    'https://jobs.example.test/engineering/backend-engineer',
    'https://example.test/jobs/123?ref=emailed',
    'https://example.test/en-CA/careers/posting',
    'https://example.test/job-detail/123',
    'https://example.test/en/jobDetails.aspx?id=123',
    'https://example.test/JOBS/account-manager',
  ]) assert.equal(looksLikeJobUrl(url), true, url);
});

test('passive prompts ignore private routes, unrelated pages, query-only hints and invalid URLs', () => {
  for (const url of [
    'https://jobs.example.test/sign-in',
    'https://careers.example.test/en/my-account/settings',
    'https://jobs.example.test/jobs/123/apply',
    'https://jobs.example.test/%70rofile',
    'https://accounts.example.test/jobs/123',
    'https://example.test/my-applications/jobs',
    'https://example.test/news/jobs-report',
    'https://mycareersguide.example.test/',
    'https://example.test/?utm_campaign=/jobs/123&jobId=123',
    'https://example.test/#/careers/posting',
    'http://jobs.example.test/jobs/123',
    'https://name:secret@jobs.example.test/',
    'chrome://extensions/jobs',
    'https:jobs.example.test',
    'https://jobs.example.test/%zz',
    'not a URL', null, undefined,
  ]) assert.equal(looksLikeJobUrl(url), false, String(url));
});

test('job board access never requests the wildcard reserved for one-site requests', () => {
  assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
  assert.ok(!manifest.host_permissions.some((pattern) => pattern.includes('*://') || pattern === '<all_urls>'));
  assert.ok(jobBoards.length > 0);
  assert.ok(!jobBoards.includes('https://*/*'));
  assert.equal(jobBoardPattern('https://www.linkedin.com/jobs/view/42', jobBoards), 'https://www.linkedin.com/*');
  assert.equal(jobBoardPattern('https://www.linkedin.com/feed/', jobBoards), '');
  assert.equal(customCareersSite('https://www.linkedin.com/feed/', jobBoards), null);
  assert.equal(jobBoardPattern('https://corp.wd3.myworkdayjobs.com/job/42', jobBoards), 'https://*.myworkdayjobs.com/*');
});

test('custom careers sites request an exact HTTPS hostname and store the full origin', () => {
  assert.deepEqual(customCareersSite('https://careers.example.test:8443/jobs/42', jobBoards), {
    host: 'careers.example.test:8443', hostname: 'careers.example.test',
    origin: 'https://careers.example.test:8443', pattern: 'https://careers.example.test/*',
  });
  assert.equal(customCareersSite('https://*/jobs', jobBoards), null);
  assert.equal(customCareersSite('http://careers.example.test/jobs', jobBoards), null);
  assert.equal(customCareersSite('https://name:secret@careers.example.test/jobs', jobBoards), null);
});

test('browser access by itself does not satisfy the per-origin opt-in and revoke policy', async (t) => {
  const state = new Set();
  const requests = [];
  const revoked = [];
  let settings = {};
  const chrome = globalThis.chrome;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.chrome = {
    storage: { local: {
      async get() { return settings; },
      async set(value) { settings = value; },
    } },
    permissions: {
      async request({ origins }) {
        requests.push(...origins);
        for (const origin of origins) state.add(origin);
        return true;
      },
      async contains({ origins }) { return origins.every((origin) => state.has(origin)); },
      async remove({ origins }) {
        revoked.push(...origins);
        for (const origin of origins) state.delete(origin);
      },
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { locks: { request: (_name, update) => update() } },
  });
  t.after(() => {
    if (chrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = chrome;
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else delete globalThis.navigator;
  });

  const first = customCareersSite('https://careers.example.test/jobs/1', jobBoards);
  const second = customCareersSite('https://careers.example.test:8443/jobs/2', jobBoards);
  state.add(first.pattern);
  assert.equal(await customCareersSiteAllowed(first), false);
  await allowCustomCareersSite(first);
  assert.equal(await customCareersSiteAllowed(first), true);
  assert.equal(await customCareersSiteAllowed(second), false);
  await allowCustomCareersSite(second);
  assert.deepEqual(settings[CUSTOM_CAREERS_ORIGINS_KEY], [first.origin, second.origin]);
  await removeCustomCareersSite(first);
  assert.equal(await customCareersSiteAllowed(first), false);
  assert.equal(await customCareersSiteAllowed(second), true);
  assert.deepEqual(revoked, []);
  await removeCustomCareersSite(second);
  assert.deepEqual(requests, [first.pattern, second.pattern]);
  assert.deepEqual(revoked, [second.pattern]);
});

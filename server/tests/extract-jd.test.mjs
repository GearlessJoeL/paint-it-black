import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = new vm.Script(await readFile(new URL('../../extension/content/extract-jd.js', import.meta.url), 'utf8'));
const description = 'Responsibilities include monitoring deliveries and planning routes. Qualifications include experience coordinating drivers and preparing daily dispatch reports.';

// Run the actual injected script with synthetic DOM responses. No Chrome permissions or network needed.
function extract({ url, title = '', elements = {}, jsonLd = [], selection = '' }) {
  const location = new URL(url);
  const document = {
    title,
    body: { innerText: elements.body || '' },
    querySelector(selector) {
      const text = elements[selector];
      if (!text) return null;
      if (selector.startsWith('meta[')) return { getAttribute: (name) => name === 'content' ? text : null };
      return { innerText: text };
    },
    querySelectorAll(selector) {
      return selector === 'script[type="application/ld+json"]'
        ? jsonLd.map((item) => ({ textContent: JSON.stringify(item) }))
        : [];
    },
  };
  return script.runInNewContext({ document, location, window: { getSelection: () => selection }, URL, URLSearchParams });
}

test('a generic page title and heading fall back to a complete Open Graph job title', () => {
  const metaTitle = 'Full-Stack Engineer @ North-Star Labs | Ashby';
  const result = extract({
    url: 'https://jobs.ashbyhq.com/northstar-inc/42',
    title: 'Careers',
    elements: {
      h1: 'Job description',
      'meta[property="og:title"]': metaTitle,
      '[data-testid="job-posting-description"]': description,
    },
  });
  assert.equal(result.jobTitle, 'Full-Stack Engineer');
  assert.equal(result.company, 'North-Star Labs');
  assert.equal(result.pageTitle, metaTitle);
  assert.equal(result.extractorSource, 'ashby');
});

test('company-first page titles preserve hyphens and do not mistake technology names for positions', () => {
  const result = extract({
    url: 'https://jobs.lever.co/old-tenant/42',
    title: 'North-Star AI - Full-Stack Engineer - Toronto, ON | Lever',
    elements: { '.posting-page .content': description },
  });
  assert.equal(result.jobTitle, 'Full-Stack Engineer');
  assert.equal(result.company, 'North-Star AI');
  assert.equal(result.extractorSource, 'lever');
});

test('an intervening job ID is never the company or position', () => {
  for (const id of ['834210', 'Req #834210', 'REQuisition ID: ABC-834210', 'JR-834210', 'Job ID 834210', 'REQ12345-CA', 'R-123X']) {
    const result = extract({
      url: 'https://careers.example.com/job/834210',
      title: `Entry Level Software Engineer - ${id} - North-Star`,
      jsonLd: [{ '@type': 'JobPosting', title: id, hiringOrganization: id, description }],
    });
    assert.equal(result.company, 'North-Star', id);
    assert.equal(result.jobTitle, 'Entry Level Software Engineer', id);
  }
});

test('a specialty in the job heading does not override the site name', () => {
  const title = 'Senior Software Engineer - Infrastructure';
  const result = extract({
    url: 'https://careers.example.com/jobs/42', title,
    elements: { h1: title, 'meta[property="og:site_name"]': 'Bright Network', main: description },
  });
  assert.equal(result.company, 'Bright Network');
  assert.equal(result.jobTitle, title);
});

test('a structured responsibilities snippet is extended with matching visible qualifications only', () => {
  const markup = `
    <nav>Sign in · Search jobs</nav>
    <h1>Dispatch Coordinator</h1>
    <h2>Introduction</h2><p>North-Star runs a regional freight network.</p>
    <h2>Your role and responsibilities</h2><p>${description}</p>
    <h2>Required education</h2><p>High school diploma</p>
    <h2>Preferred education</h2><p>Logistics certificate</p>
    <h2>Required technical and professional expertise</h2><p>Experience managing routes</p>
    <a>https://example.com/tracker?source=widget</a>
    <h2>Preferred technical and professional experience</h2><p>Warehouse management</p>
    <h2>ABOUT BUSINESS UNIT</h2><p>Business overview</p>
    <h2>OTHER RELEVANT JOB DETAILS</h2><p>Job ID 834210</p>
    <h2>Similar jobs</h2><p>Regional Driver</p>`;
  const result = extract({
    url: 'https://careers.example.com/JobDetail/dispatch/834210',
    title: 'Dispatch Coordinator - 834210 - North-Star',
    jsonLd: [{ '@type': 'JobPosting', title: 'Dispatch Coordinator', description: `<p>${description}</p>` }],
    elements: { body: markup.replace(/<[^>]+>/g, '\n') },
  });
  assert.equal(result.extractorSource, 'job-details');
  assert.equal(result.company, 'North-Star');
  assert.equal(result.jobDescription, [
    'Introduction', 'North-Star runs a regional freight network.',
    'Your role and responsibilities', description,
    'Required education', 'High school diploma', 'Preferred education', 'Logistics certificate',
    'Required technical and professional expertise', 'Experience managing routes',
    'Preferred technical and professional experience', 'Warehouse management',
  ].join('\n'));
});

test('unmatched or recommended job text cannot supply missing qualifications', () => {
  for (const main of [
    'Responsibilities\nPrepare meals and stock the kitchen.',
    `Responsibilities\n${description}\nSimilar jobs\nCatering Assistant`,
  ]) {
    const result = extract({
      url: 'https://careers.example.com/jobs/42',
      jsonLd: [{ '@type': 'JobPosting', title: 'Dispatcher', description }],
      elements: { main: main + '\nRequired qualifications\nFood handler certification' },
    });
    assert.equal(result.extractorSource, 'json-ld');
    assert.equal(result.jobDescription, description);
  }
});

test('structured employer outranks board slugs, and a short snippet does not replace a full description', () => {
  for (const url of [
    'https://job-boards.greenhouse.io/tenant-123/jobs/42',
    'https://jobs.lever.co/tenant-123/42',
    'https://tenant-123.wd3.myworkdayjobs.com/jobs/42',
  ]) {
    const result = extract({
      url,
      elements: { '.job__description': description, '.posting-page .content': description, main: description },
      jsonLd: [{ mainEntity: {
        '@type': 'https://schema.org/JobPosting', title: 'Dispatch Coordinator', description: 'Read more',
        hiringOrganization: [{ name: 'North-Star Freight' }],
      } }],
    });
    assert.equal(result.jobTitle, 'Dispatch Coordinator');
    assert.equal(result.company, 'North-Star Freight');
    assert.equal(result.jobDescription, description);
    assert.equal(result.isJobPage, true);
  }
});

test('a page with multiple structured postings uses only a uniquely matching posting URL', () => {
  const jsonLd = [{ '@graph': [
    { '@type': 'JobPosting', title: 'Driver', hiringOrganization: 'Other', url: '?jobId=1', description: 'Other posting' },
    { '@type': 'JobPosting', title: 'Scheduler', hiringOrganization: 'North-Star', url: '?jobId=2', description },
  ] }];
  const result = extract({ url: 'https://careers.example.com/jobs?jobId=2&source=mail', jsonLd });
  assert.equal(result.jobTitle, 'Scheduler');
  assert.equal(result.company, 'North-Star');
  assert.equal(result.jobDescription, description);
  const listing = extract({ url: 'https://careers.example.com/jobs', jsonLd });
  assert.equal(listing.isJobPage, false);
  assert.equal(listing.jobTitle, '');
  assert.equal(listing.jobDescription, '');
});

test('LinkedIn captures the detail panel even while the first description container is loading', () => {
  const result = extract({
    url: 'https://www.linkedin.com/jobs/search/?currentJobId=42',
    title: '(3) North-Star hiring Dispatch Coordinator in Toronto, Canada | LinkedIn',
    elements: {
      'main h1': 'Search results',
      '#job-details': 'Loading…',
      '.jobs-description__content': description,
    },
  });
  assert.equal(result.company, 'North-Star');
  assert.equal(result.jobTitle, 'Dispatch Coordinator');
  assert.equal(result.jobDescription, description);
  assert.equal(result.extractorSource, 'linkedin');
});

test('LinkedIn accepts structured details on a posting and still waits for the detail panel on search pages', () => {
  const jsonLd = [{ '@type': 'JobPosting', description }];
  const detail = extract({
    url: 'https://www.linkedin.com/jobs/view/42/', jsonLd,
    elements: { '.top-card-layout__title': 'Dispatcher', '.topcard__org-name-link': 'North-Star' },
  });
  assert.equal(detail.jobTitle, 'Dispatcher');
  assert.equal(detail.company, 'North-Star');
  assert.equal(detail.isJobPage, true);
  assert.equal(detail.pendingSpaLoad, false);
  assert.equal(detail.extractorSource, 'json-ld');
  const search = extract({ url: 'https://www.linkedin.com/jobs/search/', jsonLd });
  assert.equal(search.isJobPage, false);
  assert.equal(search.pendingSpaLoad, true);
});

test('microdata fills missing fields while highlighted text stays authoritative', () => {
  const result = extract({
    url: 'https://careers.example.com/jobs/42',
    elements: {
      '[itemprop="title"]': 'Dispatcher (Remote)',
      '[itemprop="hiringOrganization"] [itemprop="name"]': 'North-Star',
      main: 'Different body text',
    },
    selection: description,
  });
  assert.equal(result.company, 'North-Star');
  assert.equal(result.jobTitle, 'Dispatcher');
  assert.equal(result.jobDescription, description);
  assert.equal(result.extractorSource, 'selection');
});

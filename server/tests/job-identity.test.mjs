import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveJobIdentity, sameJobPosting } from '../../extension/shared/job-identity.js';
import { buildChatPrompt, buildTailorPrompt } from '../prompt-builder.mjs';

const posting = {
  companyName: '742198',
  jobTitle: 'Beacon Entry Level Software Engineer',
  pageTitle: 'Beacon Entry Level Software Engineer - 742198 - Northstar',
  jobDescription: 'Build systems to process messages in real time. Participate in code reviews.',
};
const expected = { companyName: 'Northstar', jobTitle: posting.jobTitle };

test('a job ID between the advertised position and company is never the employer', () => {
  for (const wrong of ['742198', 'JR-742198', 'Req #742198', 'LinkedIn', 'Toronto, ON', 'Unknown', undefined]) {
    const input = { ...posting, companyName: wrong };
    assert.deepEqual(resolveJobIdentity(input), expected);
    assert.deepEqual(resolveJobIdentity(input, { companyName: wrong, jobTitle: 'Software Engineer' }), expected);
  }
  for (const id of ['Requisition ID: ABC-834210', 'REQ12345-CA', 'R-123X']) {
    const pageTitle = posting.pageTitle.replace('742198', id);
    const input = { ...posting, pageTitle, companyName: id };
    assert.deepEqual(resolveJobIdentity(input, { companyName: id, jobIdentityEvidence: { companyName: pageTitle } }), expected);
  }
  assert.deepEqual(resolveJobIdentity(posting, {
    companyName: 'Beacon', jobTitle: 'Software Engineer',
    jobIdentityEvidence: { companyName: posting.pageTitle, jobTitle: posting.jobTitle },
  }), expected);
  const details = { ...posting, jobDescription: 'At Northstar Software, we build distributed systems with Kafka.' };
  for (const companyName of ['Kafka', 'Northstar Software']) {
    assert.deepEqual(resolveJobIdentity(details, { companyName, jobIdentityEvidence: { companyName } }), expected);
  }
});

test('a supported model correction supersedes plausible but stale page hints', () => {
  const input = {
    companyName: 'Old Town', jobTitle: 'Designer', pageTitle: 'Designer at Old Town',
    jobDescription: 'Work with the Northstar engineering group as a Beacon Entry Level Software Engineer.',
  };
  assert.deepEqual(resolveJobIdentity(input, { ...expected, jobIdentityEvidence: {
    companyName: 'the Northstar engineering group', jobTitle: posting.jobTitle,
  } }), expected);
  assert.deepEqual(resolveJobIdentity(input, { companyName: 'Imaginary', jobTitle: 'Sales',
    jobIdentityEvidence: { companyName: 'Hiring at Imaginary', jobTitle: 'Sales' } }),
  { companyName: 'Old Town', jobTitle: 'Designer' });
});

test('manual corrections win independently and labeled descriptions beat conflicting mentions', () => {
  const input = {
    ...posting, companyName: 'My Organization', jobTitle: 'My Title (Remote)',
    jobDescription: 'Company: Sun + Moon\nPosition: Full-Stack Engineer (Hybrid)\nYou will integrate Northstar tooling.',
  };
  const result = { companyName: 'Sun + Moon', jobTitle: 'Full-Stack Engineer' };
  const wrong = { ...expected, jobIdentityEvidence: { companyName: 'integrate Northstar tooling' } };
  assert.deepEqual(resolveJobIdentity(input, wrong), result);
  assert.deepEqual(resolveJobIdentity({ ...input, companyManual: true }, wrong),
    { ...result, companyName: input.companyName });
  assert.deepEqual(resolveJobIdentity({ ...input, jobTitleManual: true }, wrong),
    { ...result, jobTitle: input.jobTitle });
  assert.deepEqual(resolveJobIdentity({ jobDescription: 'Company: Sun + Moon Position: Full-Stack Engineer' }), result);
  assert.deepEqual(resolveJobIdentity({ jobDescription: 'Full-Stack Engineer @ Sun + Moon\nJob description' }), result);
});

test('job descriptions and selections do not turn a specialty or recruiting prose into an employer or role', () => {
  const input = { companyName: 'Paper Hill', jobTitle: 'Senior Systems Engineer' };
  for (const jobDescription of [
    'Senior Systems Engineer - Infrastructure\nPaper Hill',
    'Paper Hill is looking for a talented individual to join our team as a Senior Systems Engineer.',
  ]) assert.deepEqual(resolveJobIdentity({ ...input, jobDescription }, input), input);
  assert.deepEqual(resolveJobIdentity({ pageTitle: '(2) Paper Hill hiring Senior Systems Engineer in Toronto | LinkedIn' }), input);
  assert.deepEqual(resolveJobIdentity({ pageTitle: 'Jobs', jobDescription: 'Help our customers use cloud services.' },
    { companyName: 'Invented', jobTitle: 'Invented' }), { companyName: '', jobTitle: '' });
});

test('section headings are not labels for the employer or position', () => {
  const jobDescription = [
    'About the Role: You will work closely with our team.',
    'About the Company: We ship services to clients globally.',
    'Join Northstar as a Beacon Entry Level Software Engineer.',
  ].join('\n');
  assert.deepEqual(resolveJobIdentity({ jobDescription }, { ...expected, jobIdentityEvidence: expected }), expected);
});

test('the specialty in a full role title is not an employer', () => {
  const jobTitle = 'Senior Software Engineer - Infrastructure';
  const input = { pageTitle: jobTitle, jobTitle, companyName: 'Bright Network',
    jobDescription: 'Design and maintain Infrastructure systems for Bright Network.' };
  assert.deepEqual(resolveJobIdentity(input), { jobTitle, companyName: 'Bright Network' });
  assert.deepEqual(resolveJobIdentity(input, { companyName: 'Infrastructure', jobTitle: 'Software Engineer',
    jobIdentityEvidence: { companyName: 'Infrastructure', jobTitle: 'Software Engineer' } }),
  { jobTitle, companyName: 'Bright Network' });
});

test('partial captures at the same URL need matching descriptions and no conflicting fields', () => {
  const original = { ...expected, jobDescription: 'Manage systems at Northstar.' };
  assert.equal(sameJobPosting(original, { ...expected, companyName: 'Northstar, Inc.' }), true);
  assert.equal(sameJobPosting(original, { jobDescription: 'Manage systems\nat Northstar.' }), true);
  assert.equal(sameJobPosting(original, { companyName: 'Northstar', jobDescription: 'Plan a community event.' }), false);
  assert.equal(sameJobPosting(original, { jobTitle: 'Marketing Director', jobDescription: original.jobDescription }), false);
  assert.equal(sameJobPosting(original, {}), false);
  assert.equal(sameJobPosting({}, {}), false);
});

test('chat and initial prompts distinguish overrides and include the page title without source URL parameters', () => {
  const input = {
    ...posting, companyName: 'Northstar', companyManual: true, masterFilename: 'resume.tex',
    masterLatex: '', sourceUrl: 'https://careers.example.test/?tracking=secret',
  };
  for (const prompt of [
    buildTailorPrompt({ ...input, companyHint: input.companyName, jobTitleHint: input.jobTitle }),
    buildChatPrompt(input),
  ]) {
    assert.match(prompt, /Verify the proposed resume title/);
    assert.match(prompt, /User-specified company: Northstar/);
    assert.match(prompt, /Unverified job title: Beacon/);
    assert.ok(prompt.includes(posting.pageTitle));
    assert.match(prompt, /jobIdentityEvidence/);
    assert.doesNotMatch(prompt, /tracking=secret/);
  }
});

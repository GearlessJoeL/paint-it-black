import assert from 'node:assert/strict';
import test from 'node:test';
import { ExperienceLibraryError } from '../experience-library-error.mjs';
import { validateExperienceRewrite } from '../experience-rewrite.mjs';

const cases = [
  {
    text: 'I kinda helped move two nightly Python jobs and didn’t own the rollout or measure savings',
    accepted: 'Contributed to the migration of 2 nightly Python jobs.',
    rejected: [
      'Migrated 2 nightly Python jobs.',
      'Led the migration of 2 nightly Python jobs.',
      'Owned the migration of 2 nightly Python jobs.',
      'Helped migrate 20 nightly Python jobs.',
      'Helped migrate 2 daily Python jobs.',
      'Helped migrate 2 nightly SQL jobs.',
      'Helped migrate 2 nightly jobs.',
      'Helped migrate 2 nightly Python jobs, improving customer satisfaction.',
      'Helped migrate 2 nightly Python jobs and cut costs by 50%.',
    ],
  },
  {
    text: 'I helped track bugs in Jira every week.',
    accepted: 'Supported weekly bug tracking in Jira.',
    rejected: [
      'Helped track bugs daily in Jira.',
      'Helped track bugs weekly in Jira, improving customer satisfaction.',
    ],
  },
  {
    text: 'I only tested a prototype.',
    accepted: 'Tested the prototype.',
    rejected: ['Deployed it to production.', 'Released the prototype.'],
  },
  {
    text: 'I started automating weekly reports.',
    accepted: 'Started to automate weekly reporting.',
    rejected: ['Automated weekly reporting.'],
  },
  {
    text: 'I tested a prototype while my coworker configured the deployment pipeline.',
    accepted: 'Tested a prototype.',
    rejected: ['Configured the deployment pipeline and tested a prototype.'],
  },
  {
    text: 'My manager led the rollout and I ran tests.',
    accepted: 'Executed tests.',
    rejected: ['Led the rollout and ran tests.'],
  },
  {
    text: 'I helped get P50 latency down to about twenty seconds.',
    accepted: 'Supported a reduction in median latency to approximately 20 s.',
    rejected: [
      'Supported a reduction in P95 latency to approximately 20 s.',
      'Supported a reduction in median latency to approximately 20 ms.',
      'Supported a reduction in median latency to 20 seconds.',
      'Supported an increase in median latency to approximately 20 seconds.',
    ],
  },
  {
    text: 'Cut P50 latency from 45 seconds to 20 seconds and P95 latency from 80 seconds to 50 seconds.',
    accepted: 'Reduced P50 latency from 45 s to 20 s and P95 latency from 80 s to 50 s.',
    rejected: [
      'Reduced P50 latency from 20 s to 45 s and P95 latency from 50 s to 80 s.',
      'Reduced P50 latency from 80 s to 50 s and P95 latency from 45 s to 20 s.',
    ],
  },
  {
    text: 'Cut latency by 10 percent and increased accuracy by 20 percent.',
    accepted: 'Reduced latency by 10% and raised accuracy by 20%.',
    rejected: ['Reduced latency by 20% and raised accuracy by 10%.'],
  },
  {
    text: '我帮忙迁了两个 nightly Python jobs，P50 大概二十秒',
    accepted: 'Helped migrate 2 nightly Python jobs with P50 around 20 seconds.',
    rejected: ['Migrated 2 nightly Python jobs with P50 around 20 seconds.'],
  },
  {
    text: '把 P50 从 900 ms 降到 300 ms',
    accepted: 'Reduced P50 from 900 milliseconds to 300 milliseconds.',
    rejected: ['Reduced P50 from 300 milliseconds to 900 milliseconds.'],
  },
  {
    text: '用 terrafrom 和 k8s 做了 deployment checks',
    accepted: 'Performed deployment checks using Terraform and Kubernetes.',
    rejected: ['Performed deployment checks using Docker and Kubernetes.'],
  },
  {
    text: 'I moved services from MySQL to PostgreSQL.',
    accepted: 'Migrated services from MySQL to PostgreSQL.',
    rejected: ['Migrated services from PostgreSQL to MySQL.'],
  },
];

test('polishing allows idiomatic and bilingual rewrites but rejects guarded factual changes', () => {
  for (const { text, accepted, rejected } of cases) {
    assert.doesNotThrow(() => validateExperienceRewrite({ text, formatted: accepted }), accepted);
    for (const formatted of rejected) {
      assert.throws(() => validateExperienceRewrite({ text, formatted }), {
        name: 'Error', statusCode: 422,
      }, formatted);
    }
  }
});

test('the role target catches conflicting attribution and the sample supplies no facts', () => {
  const target = { organization: 'Example Cafe, Inc.', sampleText: 'Automated 20 daily transactions using Python.' };
  assert.doesNotThrow(() => validateExperienceRewrite({
    text: 'At Example Cafe, I counted orders.',
    formatted: 'Counted orders at Example Cafe.',
    target,
  }));
  assert.throws(() => validateExperienceRewrite({
    text: 'At Other Company, I counted orders.',
    formatted: 'Counted orders.',
    target,
  }), /different employer/);
  assert.throws(() => validateExperienceRewrite({
    text: 'I counted orders.',
    formatted: 'Counted orders using Python.',
    target,
  }), /tool or named detail/);
  assert.throws(() => validateExperienceRewrite({
    text: 'I counted orders.',
    formatted: 'Automated 20 daily transactions using Python.',
    target,
  }), (error) => error instanceof ExperienceLibraryError && error.statusCode === 422);
});

test('keeps the user’s own work after punctuation in Chinese notes', () => {
  for (const punctuation of ['，', '；', '！', '？', '。', ',']) {
    const text = `我的同事搭了部署流水线${punctuation}我写了单元测试`;
    assert.doesNotThrow(() => validateExperienceRewrite({ text, formatted: '编写了单元测试' }), punctuation);
    assert.doesNotThrow(() => validateExperienceRewrite({ text, formatted: 'Wrote unit tests.' }), punctuation);
    assert.throws(() => validateExperienceRewrite({ text, formatted: '搭建了部署流水线并编写了单元测试' }), {
      statusCode: 422,
    }, punctuation);
  }
});

test('distinguishes an employer from a percentile or venue', () => {
  const target = { organization: 'Acme Corp' };
  for (const text of ['Measured latency at P95.', 'Presented research at NeurIPS.']) {
    assert.doesNotThrow(() => validateExperienceRewrite({ text, formatted: text, target }), text);
  }
  assert.throws(() => validateExperienceRewrite({
    text: 'I wrote tests.',
    formatted: 'Wrote tests at Other Corp.',
    target,
  }), /different employer/);
});

test('distinguishes tools from collaborators after “worked with”', () => {
  const formatted = 'Processed 500 records using Python.';
  assert.doesNotThrow(() => validateExperienceRewrite({
    text: 'I worked with Python to process 500 records.',
    formatted,
  }));
  assert.throws(() => validateExperienceRewrite({
    text: 'I worked with another engineer to process 500 records using Python.',
    formatted,
  }), /contribution or ownership/);
});

test('accepts common ways to describe a measured improvement', () => {
  assert.doesNotThrow(() => validateExperienceRewrite({
    text: 'I sped up the build by 20%.',
    formatted: 'Accelerated the build by 20%.',
  }));
  assert.doesNotThrow(() => validateExperienceRewrite({
    text: 'I cut build times by 20%.',
    formatted: 'Reduced build times by 20%.',
  }));
  assert.throws(() => validateExperienceRewrite({
    text: 'I cut build times by 20%.',
    formatted: 'Reduced build times by 30%.',
  }), { statusCode: 422 });
  assert.throws(() => validateExperienceRewrite({
    text: 'I did not speed up the build.',
    formatted: 'Accelerated the build.',
  }), /adds an outcome/);
});

test('accepts corrections of the Terraform typo regardless of case', () => {
  assert.doesNotThrow(() => validateExperienceRewrite({
    text: 'Used Terrafrom for deployment checks.',
    formatted: 'Performed deployment checks using Terraform.',
  }));
});

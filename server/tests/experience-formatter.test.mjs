import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatExperienceWithAgent } from '../experience-formatter.mjs';
import { experienceTargets } from '../experience-library.mjs';
import { createCompanionServer, fetch } from './companion-http-fixture.mjs';

const MASTER = String.raw`\documentclass{article}
\begin{document}
\section{Work Experience}
\resumeSubheading{Citi}{2024}{Application Development Analyst}{New York}
\resumeItem{Built automated reconciliation pipelines for internal reporting.}
\end{document}`;

test('formatExperienceWithAgent runs CLI agent in isolated temp cwd and strips bullet/quote wrappers', async () => {
  const calls = [];
  let observedCwdExistsDuringRun = false;
  const registry = new Map([
    ['antigravity', {
      async runStructuredPrompt(opts) {
        calls.push(opts);
        observedCwdExistsDuringRun = Boolean(opts.cwd && (await fs.stat(opts.cwd)).isDirectory());
        return { data: { formatted: '  - "Automated daily reporting workflows using Python and SQL."  ' } };
      },
    }],
  ]);

  const result = await formatExperienceWithAgent(registry, {
    text: 'i kinda automated daily reporting workflows with python and sql at citi',
    target: {
      label: 'Work Experience · Citi · 2024 · Application Development Analyst',
      organization: 'Citi',
      sampleText: 'Built automated reconciliation pipelines for internal reporting.',
    },
    agentId: 'antigravity',
    model: 'gemini-3-flash',
    effort: 'low',
  });

  assert.equal(result.formatted, 'Automated daily reporting workflows using Python and SQL.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].privateResume, true);
  assert.equal(observedCwdExistsDuringRun, true);
  assert.equal(calls[0].model, 'gemini-3-flash');
  assert.equal(calls[0].effort, 'low');
  assert.match(calls[0].prompt, /i kinda automated daily reporting workflows with python and sql at citi/);
  assert.match(calls[0].prompt, /Organization: Citi/);
  assert.match(calls[0].prompt, /Sample bullet style: Built automated reconciliation pipelines/);
  await assert.rejects(fs.access(calls[0].cwd), { code: 'ENOENT' });
});

test('formatExperienceWithAgent passes apiConfig for API backend and validates inputs safely', async () => {
  const calls = [];
  const registry = new Map([
    ['api', {
      async runStructuredPrompt(opts) {
        calls.push(opts);
        return { data: { formatted: '• Helped coordinate cross-team release schedules.' } };
      },
    }],
    ['broken', {
      async runStructuredPrompt() {
        throw new Error('HTTP 401 unauthorized key=sk-secret-value-123');
      },
    }],
    ['empty', {
      async runStructuredPrompt() {
        return { data: { formatted: '   ' } };
      },
    }],
  ]);

  const apiResult = await formatExperienceWithAgent(registry, {
    text: 'helped coordinate release schedules across teams',
    agentId: 'api',
    model: 'gpt-4o-mini',
    apiProvider: 'openai',
    apiKey: 'sk-secret',
    apiBaseUrl: 'https://api.openai.com/v1',
  });
  assert.equal(apiResult.formatted, 'Helped coordinate cross-team release schedules.');
  assert.equal(calls[0].cwd, undefined);
  assert.deepEqual(calls[0].apiConfig, {
    provider: 'openai',
    apiKey: 'sk-secret',
    baseUrl: 'https://api.openai.com/v1',
  });

  await assert.rejects(formatExperienceWithAgent(registry, {
    text: '   ', agentId: 'api', apiProvider: 'openai',
  }), { statusCode: 400 });

  await assert.rejects(formatExperienceWithAgent(registry, {
    text: 'Valid note', agentId: 'missing',
  }), { statusCode: 400 });

  await assert.rejects(formatExperienceWithAgent(registry, {
    text: 'Valid note', agentId: 'api', model: 'm', effort: 'bad effort!',
  }), { statusCode: 400 });

  await assert.rejects(
    formatExperienceWithAgent(registry, { text: 'Valid note', agentId: 'broken' }),
    (err) => err.statusCode === 502 && !err.message.includes('sk-secret-value-123'),
  );

  await assert.rejects(
    formatExperienceWithAgent(registry, { text: 'Valid note', agentId: 'empty' }),
    { statusCode: 502 },
  );
  await assert.rejects(
    formatExperienceWithAgent(registry, { text: 'Watched a release planning discussion.', agentId: 'api' }),
    { statusCode: 422 },
  );
});

test('POST /api/experiences/format formats experience notes via HTTP route', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-experience-format-http-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const resumeRepoDir = path.join(root, 'resumes');
  await fs.mkdir(resumeRepoDir, { recursive: true });
  await fs.writeFile(path.join(resumeRepoDir, 'resume.tex'), MASTER);

  const registry = new Map([
    ['antigravity', {
      async runStructuredPrompt({ prompt }) {
        assert.match(prompt, /unorganized note about migrating legacy batch jobs/);
        return { data: { formatted: 'Migrated legacy batch jobs.' } };
      },
    }],
  ]);

  const { server } = createCompanionServer({
    config: { dataDir, resumeRepoDir },
    registry,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const endpoint = `http://127.0.0.1:${server.address().port}/api/experiences/format`;
  const [target] = experienceTargets(MASTER);

  const nonJson = await fetch(endpoint, { method: 'POST', body: '{}' });
  assert.equal(nonJson.status, 415);

  const badTarget = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      master: 'resume.tex',
      targetKey: 'nonexistent',
      text: 'unorganized note about migrating legacy batch jobs',
      agentId: 'antigravity',
    }),
  });
  assert.equal(badTarget.status, 400);

  const ok = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      master: 'resume.tex',
      targetKey: target.key,
      text: 'unorganized note about migrating legacy batch jobs',
      agentId: 'antigravity',
    }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    formatted: 'Migrated legacy batch jobs.',
  });
});

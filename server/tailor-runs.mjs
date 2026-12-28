import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { reviewError, writeLocalRecord } from './review-store.mjs';

const RUN_ID = /^[a-z0-9_-]{8,100}$/i;
const MAX_LIVE_RESULTS = 64;

export function createTailorRuns(dataDir) {
  const live = new Map();
  const directory = path.join(dataDir, 'tailor-runs');
  function filename(id) {
    if (!RUN_ID.test(id)) throw reviewError('Invalid run ID.', 'INVALID_RUN_ID', 400);
    return path.join(directory, `${id}.json`);
  }

  async function read(id) {
    const current = live.get(id);
    if (current) {
      await current.ready;
      return current;
    }
    try {
      const status = JSON.parse(await fs.readFile(filename(id), 'utf8'));
      if (status.state === 'running' || status.state === 'cancelling') status.state = 'interrupted';
      return { status };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function keyFor(route, body) {
    return createHash('sha256').update(JSON.stringify([route, body.resumeId || '', body.baseVersion ?? null,
      body.sourceUrl || '', body.folderSlug || '', body.messageId || '', body.jobDescription || '',
      body.message || body.feedback || body.userPrompt || '', body.systemPrompt || '', body.pageTarget ?? null, body.mode || '',
      body.agentId || '', body.apiProvider || '', body.apiBaseUrl || '', body.model || '', body.replacesCandidateId || '',
    ])).digest('hex');
  }

  function drain(job, name, value) {
    if (['stage', 'candidate', 'done', 'chat', 'error'].includes(name)) {
      const kind = name === 'chat' ? `chat:${value.intent}` : name;
      job.events.set(kind, [name, value]);
      while (job.events.size > 12) job.events.delete(job.events.keys().next().value);
    }
    if (name === 'candidate' && value.candidate) {
      const { review, ...reference } = value.candidate;
      job.status.candidate = reference;
    }
    if (name === 'done') job.status.draft = { resumeId: value.resumeId, version: value.activeVersion };
    for (const listener of job.listeners) listener(name, value);
  }

  async function start(id, route, body, operation) {
    const file = filename(id);
    const target = keyFor(route, body);
    if (live.has(id)) {
      const existing = await read(id);
      if (existing.status.target !== target) throw reviewError('This run belongs to a different request.');
      return existing;
    }

    const controller = new AbortController();
    const entry = {
      status: { runId: id, target, state: 'running', startedAt: new Date().toISOString(),
        ...(body.resumeId && { requestedResumeId: body.resumeId }) },
      controller, listeners: new Set(), events: new Map(),
    };
    live.set(id, entry);
    entry.ready = (async () => {
      try {
        const existing = JSON.parse(await fs.readFile(file, 'utf8'));
        if (existing.target !== target) throw reviewError('This run belongs to a different request.');
        entry.status = existing;
        if (entry.status.state === 'running' || entry.status.state === 'cancelling') entry.status.state = 'interrupted';
        return false;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await writeLocalRecord(file, entry.status);
        return true;
      }
    })();
    try {
      if (!await entry.ready) return entry;
    } catch (error) {
      live.delete(id);
      throw error;
    }

    entry.completion = Promise.resolve().then(() => operation({
      signal: controller.signal,
      emit: (name, value) => drain(entry, name, value),
    })).then(() => {
      entry.status.state = controller.signal.aborted && !entry.status.draft && !entry.status.candidate ? 'cancelled' : 'complete';
    }, (error) => {
      const cancelled = controller.signal.aborted;
      entry.status.state = cancelled ? 'cancelled' : 'failed';
      entry.status.code = cancelled ? 'RUN_CANCELLED' : error.code || 'TAILOR_FAILED';
      const failure = { code: entry.status.code, message: cancelled ? 'Stopped.' : error.message || 'Request failed' };
      if (failure.code === 'RESUME_REVIEW_EXISTS' && error.pendingCandidate) {
        const { id, resumeId } = error.pendingCandidate;
        entry.status.pendingCandidate = { id, resumeId };
        failure.pendingCandidate = entry.status.pendingCandidate;
      }
      drain(entry, 'error', failure);
    }).then(async () => {
      entry.status.completedAt = new Date().toISOString();
      await writeLocalRecord(file, entry.status);
    }).finally(() => {
      for (const listener of entry.listeners) listener('run', entry.status);
      entry.listeners.clear();
      if (live.size > MAX_LIVE_RESULTS) {
        for (const [runId, run] of live) {
          if (['running', 'cancelling'].includes(run.status.state)) continue;
          live.delete(runId);
          if (live.size <= MAX_LIVE_RESULTS) break;
        }
      }
    });
    // The stream may already have disconnected. Persisted stage/result remains
    // independently readable if writing this small status record fails.
    entry.completion.catch(() => {});
    return entry;
  }

  async function cancel(id) {
    const entry = await read(id);
    if (!entry) return null;
    if (entry.status.state === 'running') {
      entry.status.state = 'cancelling';
      entry.controller?.abort();
    }
    return entry.status;
  }

  async function recoverCompleted(entry, lookup) {
    if (entry?.status.state !== 'interrupted') return entry;
    const recovered = await lookup(entry.status.runId, entry.status.requestedResumeId);
    if (recovered) {
      entry.status = { ...entry.status, ...recovered, state: 'complete', completedAt: new Date().toISOString() };
      await writeLocalRecord(filename(entry.status.runId), entry.status);
    }
    return entry;
  }

  return { read, start, cancel, recoverCompleted };
}

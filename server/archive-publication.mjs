import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeLocalRecord } from './review-store.mjs';

const JOURNAL = '.resume-publication.json';
const inProgress = new Map();
const allowed = /^(?:metadata\.json|job\.md|resume\.tex|[^/\\:\x00-\x1f\x7f]+\.pdf)$/i;

export function isCommittedSnapshot(revision, metadata) {
  if (!revision?.candidateId && !revision?.runId) return true;
  return Array.isArray(metadata?.revisions) && metadata.revisions.some((entry) => entry?.version === revision.version &&
    entry.candidateId === revision.candidateId && entry.runId === revision.runId);
}

async function hashFile(file) {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new Error('Resume archive contains an unsafe file path.');
      return createHash('sha256').update(await handle.readFile()).digest('hex');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function syncPath(file) {
  const handle = await fs.open(file, 'r');
  try {
    await handle.sync();
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally {
    await handle.close();
  }
}

function filesFor(directory, id, name) {
  const file = path.join(directory, name);
  const temporary = path.join(directory, `.${name}.${id}`);
  return { file, next: temporary + '.next', backup: temporary + '.prev' };
}

async function recover(directory) {
  const journal = path.join(directory, JOURNAL);
  const text = await fs.readFile(journal, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  if (!text) return;
  const { id, entries } = JSON.parse(text);
  const pointer = entries?.at(-1);
  if (!/^[a-f0-9-]{36}$/.test(id) || pointer?.name !== 'metadata.json' ||
      entries.some(({ name }) => !allowed.test(name))) throw new Error('Resume publication record is invalid.');
  const committed = await hashFile(path.join(directory, pointer.name)) === pointer.after;
  if (!committed) {
    for (const { name, before, after } of entries) {
      const { file, next, backup } = filesFor(directory, id, name);
      const current = await hashFile(file);
      if (current === before) continue;
      if (current !== after) throw new Error('A resume file changed outside Paint It Black during publication recovery.');
      if (before) {
        if (await hashFile(backup) !== before) throw new Error('The saved resume backup is unavailable.');
        await fs.copyFile(backup, next + '.restore');
        await syncPath(next + '.restore');
        await fs.rename(next + '.restore', file);
      } else await fs.rm(file, { force: true });
    }
  }
  await syncPath(directory);
  await fs.rm(journal, { force: true });
  await syncPath(directory);
  await Promise.allSettled(entries.flatMap(({ name }) => {
    const { next, backup } = filesFor(directory, id, name);
    return [next, backup, next + '.restore'].map((filename) => fs.rm(filename, { force: true }));
  }));
}

export async function recoverArchivePublication(directory) {
  const current = inProgress.get(directory);
  if (current) return current;
  const task = recover(directory);
  inProgress.set(directory, task);
  try { await task; } finally { inProgress.delete(directory); }
}

export async function publishArchiveFiles(files, checkBase) {
  const listings = [...files].sort(([left], [right]) =>
    Number(path.basename(left) === 'metadata.json') - Number(path.basename(right) === 'metadata.json'));
  const pointer = listings.at(-1)?.[0];
  if (!pointer || path.basename(pointer) !== 'metadata.json') throw new Error('Resume publication requires metadata.');
  const directory = path.dirname(pointer);
  await recoverArchivePublication(directory);
  const id = randomUUID();
  const entries = [];
  let journalWritten = false;
  let finish;
  const journal = path.join(directory, JOURNAL);
  try {
    for (const [filename, input] of listings) {
      const name = path.basename(filename);
      if (path.dirname(filename) !== directory || !allowed.test(name)) throw new Error('Resume publication includes an invalid path.');
      const { file, next, backup } = filesFor(directory, id, name);
      const entry = { name, before: await hashFile(file), after: null };
      entries.push(entry);
      if (entry.before) {
        await fs.copyFile(file, backup, constants.COPYFILE_EXCL);
        await syncPath(backup);
      }
      if (input.source) await fs.copyFile(input.source, next, constants.COPYFILE_EXCL);
      else await fs.writeFile(next, input.data ?? input.text, { flag: 'wx', mode: 0o600 });
      await fs.chmod(next, 0o600);
      await syncPath(next);
      entry.after = await hashFile(next);
    }
    await checkBase();
    inProgress.set(directory, new Promise((resolve) => { finish = resolve; }));
    await writeLocalRecord(journal, { id, entries });
    journalWritten = true;
    await syncPath(directory);
    for (const { name } of entries) {
      const { file, next } = filesFor(directory, id, name);
      await fs.rename(next, file);
    }
    await recover(directory);
  } catch (error) {
    if (journalWritten && await hashFile(pointer) === entries.at(-1).after) return;
    if (journalWritten) await recover(directory);
    throw error;
  } finally {
    if (!journalWritten) await Promise.allSettled(entries.flatMap(({ name }) => {
      const { next, backup } = filesFor(directory, id, name);
      return [next, backup].map((filename) => fs.rm(filename, { force: true }));
    }));
    if (finish) {
      inProgress.delete(directory);
      finish();
    }
  }
}

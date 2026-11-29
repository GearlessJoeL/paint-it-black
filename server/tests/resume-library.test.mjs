import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ResumeLibrary } from '../resume-library.mjs';
import { resumeItemId, revisionDirectories } from '../resume-workspaces.mjs';

async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-library-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const root = await fs.realpath(temporary);
  const config = {
    dataDir: path.join(root, 'data'),
    revisionsDir: path.join(root, 'revisions'),
    resumeRepoDir: path.join(root, 'workspace'),
    resumeConfigured: true,
    resumeLibraryRoots: [],
  };
  await writeFiles(config.resumeRepoDir, { 'resume.tex': 'current master', 'resume.pdf': 'current PDF' });
  return { root, config, library: new ResumeLibrary({ config }) };
}

async function writeFiles(directory, files) {
  await fs.mkdir(directory, { recursive: true });
  await Promise.all(Object.entries(files).map(([name, value]) => fs.writeFile(path.join(directory, name), value)));
}

async function draft(workspace, label, files = {}) {
  const directory = path.join(workspace, 'tailored', 'test-job');
  await writeFiles(directory, {
    'resume.tex': `${label} tex`,
    'resume.pdf': `${label} pdf`,
    'metadata.json': JSON.stringify({ companyName: label, jobTitle: 'Analyst', masterUsed: 'resume.tex', activeVersion: 1 }),
    ...files,
  });
  return directory;
}

async function snapshot(directory, label, index = 1) {
  await writeFiles(directory, {
    [`v${index}.tex`]: `${label} tex`,
    [`v${index}.pdf`]: `${label} pdf`,
    [`v${index}.json`]: JSON.stringify({ version: index }),
  });
}

test('catalogs imports, masters, drafts, grouped loose assets and independent legacy files', async (t) => {
  const { root, config, library } = await fixture(t);
  const earlier = path.join(config.dataDir, 'resume', 'resume-123-abcd');
  await writeFiles(earlier, {
    'resume.tex': 'old master', 'resume.pdf': 'old PDF', 'original.pdf': 'original upload',
    'resume-import.json': JSON.stringify({ filename: 'Fictional Jane.pdf', importedAt: '2026-01-11T12:00:00Z' }),
  });
  await writeFiles(config.resumeRepoDir, { 'Portfolio.pdf': 'loose pdf', 'Portfolio.TeX': 'loose TeX', 'notes.md': 'unrelated notes' });
  await fs.symlink(path.join(config.resumeRepoDir, 'Portfolio.pdf'), path.join(config.resumeRepoDir, 'linked.pdf'));
  const prepared = await draft(earlier, 'Earlier', {
    'metadata.json': JSON.stringify({
      folderSlug: 'test-job', companyName: 'Earlier', jobTitle: 'Analyst',
      masterUsed: 'missing.tex', pdfFilename: '../../../Portfolio.pdf',
    }),
  });
  await fs.symlink(prepared, path.join(path.dirname(prepared), 'linked-job'));
  await snapshot(path.join(config.revisionsDir, 'unknown-job'), 'independent', 4);
  const list = await library.list();
  assert.deepEqual(Object.keys(list), ['items']);
  const { items } = list;
  assert.equal(items.length, 5);
  assert.equal(items[0].name, 'resume.tex');
  assert.equal(items[0].active, true);
  const imported = items.find(({ name }) => name === 'Fictional Jane.pdf');
  assert.equal(imported.kind, 'master');
  assert.equal(imported.active, false);
  assert.equal(imported.updatedAt, '2026-01-11T12:00:00.000Z');
  const loose = items.find(({ name }) => name === 'Portfolio.TeX');
  assert.equal(loose.kind, 'loose');
  assert.equal(loose.hasPdf, true);
  assert.equal(loose.hasTex, true);
  assert.equal((await library.lookup(loose.id)).files.pdf.filename, 'Portfolio.pdf');
  const tailored = items.find(({ companyName }) => companyName === 'Earlier');
  assert.equal(tailored.kind, 'draft');
  assert.equal(tailored.canLoad, false);
  assert.equal((await library.asset(tailored.id, 'pdf')).path, path.join(prepared, 'resume.pdf'));
  const legacy = items.find(({ kind }) => kind === 'legacy');
  assert.deepEqual(legacy.versions, [{ version: 4, hasPdf: true, hasTex: true }]);
  assert.equal(legacy.canLoad, false);
  assert.equal(legacy.canDelete, true);
  assert.equal(legacy.positionSlug, 'unknown-job');
  assert.equal(legacy.positionKey, null);
  assert.equal((await library.asset(legacy.id, 'tex', 4)).filename, 'resume-unknown-job-v4.tex');
  assert.equal(await library.asset(legacy.id, 'pdf', 3), null);
  assert.equal(await library.lookup('../workspace'), null);
  assert.ok(!JSON.stringify(items).includes(root));
});

test('deletion keeps isolated draft revisions and unlinked legacy history in the correct workspace', async (t) => {
  const { config, library } = await fixture(t);
  const earlier = path.join(config.dataDir, 'resume', 'resume-123-abcd');
  await writeFiles(earlier, { 'resume.tex': 'old master' });
  const currentDraft = await draft(config.resumeRepoDir, 'Current', { 'personal.txt': 'retained' });
  const priorDraft = await draft(earlier, 'Earlier');
  const { scopedDir, legacyDir } = await revisionDirectories(config, 'test-job');
  await snapshot(scopedDir, 'Current', 2);
  await snapshot(legacyDir, 'Earlier');
  const { items } = await library.list();
  const active = items.find(({ companyName }) => companyName === 'Current');
  const prior = items.find(({ companyName }) => companyName === 'Earlier');
  const legacy = items.find(({ kind }) => kind === 'legacy');
  assert.notEqual(active.id, prior.id);
  assert.equal(prior.canLoad, true);
  assert.equal((await library.lookup(prior.id)).masterFilename, 'resume.tex');
  assert.deepEqual(active.versions.map(({ version }) => version), [2]);
  assert.deepEqual(prior.versions, []);
  assert.ok(legacy);

  const removed = await library.delete(active.id);
  assert.equal(removed.items.some(({ id }) => id === active.id), false);
  assert.deepEqual(removed.items.find(({ id }) => id === prior.id).versions, []);
  assert.equal(removed.items.some(({ id }) => id === legacy.id), true);
  assert.deepEqual(Object.keys(removed), ['items']);
  await assert.rejects(fs.access(path.join(currentDraft, 'resume.tex')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(scopedDir, 'v2.tex')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(currentDraft, 'personal.txt'), 'utf8'), 'retained');
  assert.equal(await fs.readFile(path.join(priorDraft, 'resume.tex'), 'utf8'), 'Earlier tex');
  assert.equal(await fs.readFile(path.join(legacyDir, 'v1.tex'), 'utf8'), 'Earlier tex');

  await assert.rejects(library.delete(active.id), { statusCode: 404 });

  const owner = path.join(legacyDir, '.workspace-owner.json');
  const ownerRecord = await fs.readFile(owner, 'utf8');
  await writeFiles(legacyDir, { 'notes.pdf': 'unrelated', 'v5.json': '{"independent":true}' });
  await fs.symlink(path.join(priorDraft, 'resume.pdf'), path.join(legacyDir, 'v7.pdf'));
  const deletedLegacy = await library.delete(legacy.id);
  assert.equal(deletedLegacy.items.some(({ id }) => id === legacy.id), false);
  assert.ok(deletedLegacy.items.some(({ id }) => id === prior.id));
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.tex')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.pdf')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.json')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(priorDraft, 'resume.pdf'), 'utf8'), 'Earlier pdf');
  assert.equal(await fs.readFile(owner, 'utf8'), ownerRecord);
  assert.equal(await fs.readFile(path.join(legacyDir, 'notes.pdf'), 'utf8'), 'unrelated');
  assert.equal(await fs.readFile(path.join(legacyDir, 'v5.json'), 'utf8'), '{"independent":true}');
  assert.equal(await fs.readlink(path.join(legacyDir, 'v7.pdf')), path.join(priorDraft, 'resume.pdf'));
});

test('protects the active master, rolls back failed activation, and leaves tailored children in place', async (t) => {
  const { config } = await fixture(t);
  const earlier = path.join(config.dataDir, 'resume', 'resume-123-abcd');
  await writeFiles(earlier, { 'resume.tex': 'old master', 'resume.pdf': 'old pdf' });
  const currentDraft = await draft(config.resumeRepoDir, 'Current');
  const sourceWorkspace = config.resumeRepoDir;
  let failActivation = true;
  const library = new ResumeLibrary({
    config,
    activateMaster(item) {
      if (failActivation) throw new Error('Activation failed');
      config.resumeLibraryRoots = [sourceWorkspace];
      config.resumeRepoDir = item.workspace;
      config.resumeMasterFilename = item.masterFilename;
    },
  });
  const { items } = await library.list();
  const current = items.find(({ active }) => active);
  const replacement = items.find(({ kind, active }) => kind === 'master' && !active);
  await assert.rejects(library.delete(current.id), { statusCode: 409 });
  await assert.rejects(library.delete(current.id, { replacementId: replacement.id }), { statusCode: 500 });
  assert.equal(await fs.readFile(path.join(sourceWorkspace, 'resume.tex'), 'utf8'), 'current master');
  assert.equal(await fs.readFile(path.join(sourceWorkspace, 'resume.pdf'), 'utf8'), 'current PDF');
  assert.deepEqual(await fs.readdir(config.dataDir), ['resume']);
  failActivation = false;
  const deleted = await library.delete(current.id, { replacementId: replacement.id });
  assert.equal(deleted.items.find(({ active }) => active).id, replacement.id);
  assert.equal(deleted.items.some(({ id }) => id === current.id), false);
  assert.equal(deleted.items.find(({ companyName }) => companyName === 'Current').canLoad, false);
  assert.equal(await fs.readFile(path.join(currentDraft, 'resume.tex'), 'utf8'), 'Current tex');
  await assert.rejects(fs.access(path.join(sourceWorkspace, 'resume.tex')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(sourceWorkspace, 'resume.pdf')), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(config.dataDir), ['resume']);
});

test('deletion moves only recognized files and never follows symlinks', async (t) => {
  const { root, config, library } = await fixture(t);
  const outside = path.join(root, 'outside');
  await writeFiles(outside, { 'new.pdf': 'separate user content' });
  await writeFiles(config.resumeRepoDir, { 'new.tex': 'delete me', 'new.txt': 'unrelated' });
  const alias = path.join(config.resumeRepoDir, 'new.pdf');
  await fs.symlink(path.join(outside, 'new.pdf'), alias);
  const item = (await library.list()).items.find(({ kind }) => kind === 'loose');
  assert.equal(item.hasTex, true);
  assert.equal(item.hasPdf, false);
  const result = await library.delete(item.id);
  assert.equal(result.items.some(({ id }) => id === item.id), false);
  await assert.rejects(fs.access(path.join(config.resumeRepoDir, 'new.tex')), { code: 'ENOENT' });
  assert.equal(await fs.readlink(alias), path.join(outside, 'new.pdf'));
  assert.equal(await fs.readFile(path.join(outside, 'new.pdf'), 'utf8'), 'separate user content');
  assert.equal(await fs.readFile(path.join(config.resumeRepoDir, 'new.txt'), 'utf8'), 'unrelated');
  assert.deepEqual(await fs.readdir(config.dataDir), []);
});

test('groups by relative stem, retains source identity on selection, and skips other roots and internal folders', async (t) => {
  const { config, library } = await fixture(t);
  const nested = path.join(config.resumeRepoDir, 'Applications', 'Archive');
  const separateRoot = path.join(config.resumeRepoDir, 'Older Workspace');
  config.resumeLibraryRoots = [separateRoot];
  await writeFiles(config.resumeRepoDir, { 'academic.tex': 'loose top level' });
  await writeFiles(nested, { 'academic.tex': 'nested tex', 'academic.PDF': 'nested pdf' });
  await writeFiles(separateRoot, { 'resume.tex': 'separate master' });
  await writeFiles(path.join(config.resumeRepoDir, '.git'), { 'note.pdf': 'hidden file' });
  await writeFiles(path.join(config.resumeRepoDir, 'runtime'), { 'download.pdf': 'managed file' });
  await fs.symlink(nested, path.join(config.resumeRepoDir, 'linked folder'));
  const listed = (await library.list()).items;
  assert.equal(listed.length, 4);
  const nestedId = resumeItemId('source', config.resumeRepoDir, path.relative(config.resumeRepoDir, path.join(nested, 'academic')));
  const nestedItem = listed.find(({ id }) => id === nestedId);
  assert.equal(nestedItem.kind, 'loose');
  assert.equal(nestedItem.hasPdf, true);
  assert.equal(nestedItem.hasTex, true);
  assert.match(nestedItem.workspaceLabel, /Applications/);
  const topLevelId = resumeItemId('source', config.resumeRepoDir, 'academic');
  assert.equal(listed.find(({ id }) => id === topLevelId).kind, 'loose');
  config.resumeMasterFilename = 'academic.tex';
  const selected = (await library.list()).items.find(({ id }) => id === topLevelId);
  assert.equal(selected.kind, 'master');
  assert.equal(selected.active, true);
  const deleted = await library.delete(nestedId);
  assert.equal(deleted.items.some(({ id }) => id === nestedId), false);
  assert.equal(await fs.readFile(path.join(config.resumeRepoDir, 'academic.tex'), 'utf8'), 'loose top level');
  assert.deepEqual(await fs.readdir(nested), []);
});

test('verified uniquely owned legacy revisions are deleted with their draft', async (t) => {
  const { config, library } = await fixture(t);
  await draft(config.resumeRepoDir, 'Current');
  const { legacyDir } = await revisionDirectories(config, 'test-job');
  await snapshot(legacyDir, 'Current');
  const list = (await library.list()).items;
  const item = list.find(({ kind }) => kind === 'draft');
  assert.deepEqual(item.versions, [{ version: 1, hasPdf: true, hasTex: true }]);
  assert.equal(list.some(({ kind }) => kind === 'legacy'), false);
  const deleted = await library.delete(item.id);
  assert.equal(deleted.items.some(({ kind }) => kind === 'legacy'), false);
  assert.equal(deleted.items.some(({ id }) => id === item.id), false);
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.pdf')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.tex')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.json')), { code: 'ENOENT' });
});

test('an old legacy item ID cannot delete snapshots that now belong to a draft', async (t) => {
  const { config, library } = await fixture(t);
  const { legacyDir } = await revisionDirectories(config, 'test-job');
  await snapshot(legacyDir, 'Current');
  const legacy = (await library.list()).items.find(({ kind }) => kind === 'legacy');
  assert.ok(legacy?.canDelete);
  await draft(config.resumeRepoDir, 'Current');
  await assert.rejects(library.delete(legacy.id), { statusCode: 404 });
  assert.equal(await fs.readFile(path.join(legacyDir, 'v1.tex'), 'utf8'), 'Current tex');
  const current = (await library.list()).items.find(({ kind }) => kind === 'draft');
  assert.deepEqual(current.versions, [{ version: 1, hasPdf: true, hasTex: true }]);
});

test('recovers display names and groups only verified company and role pairs', async (t) => {
  const { config, library } = await fixture(t);
  const earlier = path.join(config.dataDir, 'resume', 'resume-123-abcd');
  await writeFiles(earlier, { 'resume.tex': 'older master' });
  const slug = 'alpha-beta-engineer';
  await writeFiles(path.join(config.resumeRepoDir, 'tailored', slug), {
    'resume.pdf': 'current PDF',
    'metadata.json': JSON.stringify({ folderSlug: slug, companyName: 'Alpha Beta Inc.', jobTitle: 'Engineer' }),
  });
  await writeFiles(path.join(earlier, 'tailored', slug), {
    'resume.pdf': 'older PDF',
    'metadata.json': JSON.stringify({ folderSlug: slug, companyName: 'Alpha' }),
    'job.md': '# Alpha — Beta Engineer\n\n## Original Job Description\nDetails.',
  });
  await writeFiles(path.join(config.resumeRepoDir, 'tailored', 'migrated-draft'), {
    'resume.pdf': 'other PDF',
    'metadata.json': JSON.stringify({ companyName: 'ALPHA BETA', jobTitle: 'Engineer' }),
  });
  await snapshot(path.join(config.revisionsDir, 'citi-junior-developer'), 'Raw');
  const knownLegacy = path.join(config.revisionsDir, 'old-archive');
  await snapshot(knownLegacy, 'Old', 1);
  await fs.writeFile(path.join(knownLegacy, 'v1.json'), JSON.stringify({
    version: 1, companyName: 'Citi', jobTitle: 'Junior Developer',
  }));
  await snapshot(knownLegacy, 'Newest', 2);
  await fs.writeFile(path.join(knownLegacy, 'v2.json'), JSON.stringify({
    version: 21, companyName: 'Incorrect', jobTitle: 'Incompatible Metadata',
  }));

  const { items } = await library.list();
  const collision = items.filter(({ positionSlug }) => positionSlug === slug);
  assert.deepEqual(collision.map(({ positionKey }) => positionKey).sort(), ['alpha-beta:engineer', 'alpha:beta-engineer']);
  assert.equal(collision.find(({ jobTitle }) => jobTitle === 'Beta Engineer').companyName, 'Alpha');
  assert.equal(items.find(({ positionSlug }) => positionSlug === 'migrated-draft').positionKey, 'alpha-beta:engineer');
  const guessed = items.find(({ positionSlug }) => positionSlug === 'citi-junior-developer');
  assert.deepEqual([guessed.companyName, guessed.jobTitle, guessed.positionKey], ['Citi', 'Junior Developer', null]);
  const known = items.find(({ positionSlug }) => positionSlug === 'old-archive');
  assert.deepEqual([known.companyName, known.jobTitle, known.positionKey], ['Citi', 'Junior Developer', 'citi:junior-developer']);
});

test('preexisting Trash data stays untouched and outside the catalog', async (t) => {
  const { config, library } = await fixture(t);
  config.dataDir = config.resumeRepoDir;
  const previousTrash = path.join(config.dataDir, 'resume-trash', 'prior-item');
  await writeFiles(previousTrash, { 'copy.pdf': 'previously archived PDF', 'item.json': '{"old":true}' });
  await writeFiles(config.resumeRepoDir, { 'application.pdf': 'local PDF', 'application.tex': 'local source' });
  const item = (await library.list()).items.find(({ kind }) => kind === 'loose');
  assert.equal(item.name, 'application.tex');
  const deleted = await library.delete(item.id);
  assert.deepEqual(deleted.items.map(({ name }) => name), ['resume.tex']);
  assert.equal(await fs.readFile(path.join(previousTrash, 'copy.pdf'), 'utf8'), 'previously archived PDF');
  assert.equal(await fs.readFile(path.join(previousTrash, 'item.json'), 'utf8'), '{"old":true}');
  assert.deepEqual((await fs.readdir(config.dataDir)).sort(), ['resume-trash', 'resume.pdf', 'resume.tex']);
});

test('deletes a managed import source, generated output, and owned import metadata', async (t) => {
  const { config, library } = await fixture(t);
  const imported = path.join(config.dataDir, 'resume', 'resume-123456-abcde');
  await writeFiles(imported, {
    'resume.tex': 'original editable source', 'resume.pdf': 'generated PDF',
    'original.pdf': 'original PDF', 'resume-import.json': JSON.stringify({ filename: 'Fictional.pdf' }),
  });
  const item = (await library.list()).items.find(({ name }) => name === 'Fictional.pdf');
  const deleted = await library.delete(item.id);
  assert.equal(deleted.items.some(({ id }) => id === item.id), false);
  assert.deepEqual(await fs.readdir(imported), []);
});

test('a raw resume in the first-run inbox must be imported before becoming a master', async (t) => {
  const { config, library } = await fixture(t);
  const inbox = path.join(config.dataDir, 'resume');
  const imported = path.join(inbox, 'resume-123456-abcde');
  config.resumeRepoDir = inbox;
  config.resumeConfigured = false;
  await writeFiles(inbox, { 'resume.tex': 'unvalidated source', 'resume.pdf': 'paired export' });
  await writeFiles(imported, { 'resume.tex': 'validated source' });
  const rawId = resumeItemId('source', inbox, 'resume');
  const importedId = resumeItemId('source', imported, 'resume');
  const first = (await library.list()).items;
  const raw = first.find(({ id }) => id === rawId);
  assert.equal(raw.kind, 'loose');
  assert.equal(raw.canLoad, true);
  assert.equal(raw.active, false);
  assert.equal(first.find(({ id }) => id === importedId).kind, 'master');

  config.resumeLibraryRoots = [inbox];
  assert.equal((await library.lookup(rawId)).kind, 'master');
});

test('exposes sanitized sourceUrl from metadata, job.md fallback, and legacy snapshots', async (t) => {
  const { config, library } = await fixture(t);
  await writeFiles(path.join(config.resumeRepoDir, 'tailored', 'meta-job'), {
    'resume.pdf': 'PDF',
    'metadata.json': JSON.stringify({
      folderSlug: 'meta-job', companyName: 'MetaCorp', jobTitle: 'SWE',
      sourceUrl: 'https://careers.metacorp.test/jobs/42?utm=1',
    }),
  });
  await writeFiles(path.join(config.resumeRepoDir, 'tailored', 'jobmd-fallback'), {
    'resume.pdf': 'PDF',
    'metadata.json': JSON.stringify({
      folderSlug: 'jobmd-fallback', companyName: 'FallbackCo', jobTitle: 'Dev',
      sourceUrl: 'javascript:alert(1)',
    }),
    'job.md': '# FallbackCo — Dev\n\n**Source:** https://jobs.fallback.test/role/9\n\n## Original Job Description\n**Source:** https://ignored.test/\nDetails.',
  });
  await writeFiles(path.join(config.resumeRepoDir, 'tailored', 'unsafe-url'), {
    'resume.pdf': 'PDF',
    'metadata.json': JSON.stringify({
      folderSlug: 'unsafe-url', companyName: 'UnsafeCo', jobTitle: 'Dev',
      sourceUrl: 'file:///etc/passwd',
    }),
  });
  const legacyDir = path.join(config.revisionsDir, 'legacy-role');
  await snapshot(legacyDir, 'Legacy', 1);
  await fs.writeFile(path.join(legacyDir, 'v1.json'), JSON.stringify({
    version: 1, companyName: 'LegacyCo', jobTitle: 'Role', sourceUrl: 'https://legacy.test/post/1',
  }));

  const { items } = await library.list();
  const bySlug = (slug) => items.find(({ positionSlug }) => positionSlug === slug);
  assert.equal(bySlug('meta-job').sourceUrl, 'https://careers.metacorp.test/jobs/42?utm=1');
  assert.equal(bySlug('jobmd-fallback').sourceUrl, 'https://jobs.fallback.test/role/9');
  assert.equal(bySlug('unsafe-url').sourceUrl, '');
  assert.equal(bySlug('legacy-role').sourceUrl, 'https://legacy.test/post/1');
});

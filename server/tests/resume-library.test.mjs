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
  const { items, trash } = await library.list();
  assert.deepEqual(trash, []);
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
  assert.equal(legacy.canDelete, false);
  assert.equal((await library.asset(legacy.id, 'tex', 4)).filename, 'resume-unknown-job-v4.tex');
  assert.equal(await library.asset(legacy.id, 'pdf', 3), null);
  assert.equal(await library.lookup('../workspace'), null);
  assert.ok(!JSON.stringify(items).includes(root));
});

test('trash keeps isolated draft revisions and unlinked legacy history in the correct workspace', async (t) => {
  const { config, library } = await fixture(t);
  const earlier = path.join(config.dataDir, 'resume', 'resume-123-abcd');
  await writeFiles(earlier, { 'resume.tex': 'old master' });
  const currentDraft = await draft(config.resumeRepoDir, 'Current', { 'personal.txt': 'retained' });
  const priorDraft = await draft(earlier, 'Earlier');
  const { scopedDir, legacyDir } = await revisionDirectories(config, 'test-job');
  await snapshot(scopedDir, 'Current', 2);
  await snapshot(legacyDir, 'Earlier');
  let { items } = await library.list();
  const active = items.find(({ companyName }) => companyName === 'Current');
  const prior = items.find(({ companyName }) => companyName === 'Earlier');
  const legacy = items.find(({ kind }) => kind === 'legacy');
  assert.notEqual(active.id, prior.id);
  assert.equal(prior.canLoad, true);
  assert.equal((await library.lookup(prior.id)).masterFilename, 'resume.tex');
  assert.deepEqual(active.versions.map(({ version }) => version), [2]);
  assert.deepEqual(prior.versions, []);
  assert.ok(legacy);

  const removed = await library.trash(active.id);
  assert.equal(removed.items.some(({ id }) => id === active.id), false);
  assert.deepEqual(removed.items.find(({ id }) => id === prior.id).versions, []);
  assert.equal(removed.items.some(({ id }) => id === legacy.id), true);
  assert.equal(removed.trash[0].id, active.id);
  await assert.rejects(fs.access(path.join(currentDraft, 'resume.tex')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(scopedDir, 'v2.tex')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(currentDraft, 'personal.txt'), 'utf8'), 'retained');
  assert.equal(await fs.readFile(path.join(priorDraft, 'resume.tex'), 'utf8'), 'Earlier tex');
  assert.equal(await fs.readFile(path.join(legacyDir, 'v1.tex'), 'utf8'), 'Earlier tex');

  const restored = await library.restore(active.id);
  assert.deepEqual(restored.trash, []);
  assert.equal(restored.items.find(({ id }) => id === active.id).versions[0].version, 2);
  assert.equal(await fs.readFile(path.join(currentDraft, 'resume.tex'), 'utf8'), 'Current tex');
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
  await assert.rejects(library.trash(current.id), { statusCode: 409 });
  await assert.rejects(library.trash(current.id, { replacementId: replacement.id }), { statusCode: 500 });
  assert.equal(await fs.readFile(path.join(sourceWorkspace, 'resume.tex'), 'utf8'), 'current master');
  assert.deepEqual((await library.list()).trash, []);
  failActivation = false;
  const trashed = await library.trash(current.id, { replacementId: replacement.id });
  assert.equal(trashed.items.find(({ active }) => active).id, replacement.id);
  assert.equal(trashed.items.some(({ id }) => id === current.id), false);
  assert.equal(trashed.items.find(({ companyName }) => companyName === 'Current').canLoad, false);
  assert.equal(await fs.readFile(path.join(currentDraft, 'resume.tex'), 'utf8'), 'Current tex');
  assert.equal((await library.restore(current.id)).items.find(({ active }) => active).id, replacement.id);
});

test('restore preflights an existing replacement and never overwrites unrelated files', async (t) => {
  const { config, library } = await fixture(t);
  await writeFiles(config.resumeRepoDir, { 'new.pdf': 'this pdf', 'new.tex': 'this tex' });
  const item = (await library.list()).items.find(({ kind }) => kind === 'loose');
  assert.equal(item.hasTex, true);
  await library.trash(item.id);
  const revivedPdf = path.join(config.resumeRepoDir, 'new.pdf');
  await fs.writeFile(revivedPdf, 'separate user content');
  await assert.rejects(library.restore(item.id), { statusCode: 409 });
  assert.equal(await fs.readFile(revivedPdf, 'utf8'), 'separate user content');
  await assert.rejects(fs.access(path.join(config.resumeRepoDir, 'new.tex')), { code: 'ENOENT' });
  assert.equal((await library.list()).trash[0].id, item.id);
  await fs.unlink(revivedPdf);
  assert.deepEqual((await library.restore(item.id)).trash, []);
  assert.equal(await fs.readFile(revivedPdf, 'utf8'), 'this pdf');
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
  assert.deepEqual((await library.trash(nestedId)).trash.map(({ id }) => id), [nestedId]);
  assert.equal(await fs.readFile(path.join(config.resumeRepoDir, 'academic.tex'), 'utf8'), 'loose top level');
  assert.ok((await library.restore(nestedId)).items.some(({ id }) => id === nestedId));
});

test('verified uniquely owned legacy revisions are trashed and restored with their draft', async (t) => {
  const { config, library } = await fixture(t);
  await draft(config.resumeRepoDir, 'Current');
  const { legacyDir } = await revisionDirectories(config, 'test-job');
  await snapshot(legacyDir, 'Current');
  const list = (await library.list()).items;
  const item = list.find(({ kind }) => kind === 'draft');
  assert.deepEqual(item.versions, [{ version: 1, hasPdf: true, hasTex: true }]);
  assert.equal(list.some(({ kind }) => kind === 'legacy'), false);
  const trashed = await library.trash(item.id);
  assert.equal(trashed.items.some(({ kind }) => kind === 'legacy'), false);
  await assert.rejects(fs.access(path.join(legacyDir, 'v1.pdf')), { code: 'ENOENT' });
  const restored = await library.restore(item.id);
  assert.deepEqual(restored.items.find(({ id }) => id === item.id).versions, item.versions);
  assert.equal(await fs.readFile(path.join(legacyDir, 'v1.pdf'), 'utf8'), 'Current pdf');
});

test('restore refuses a tampered manifest outside approved roots and preserves stored files', async (t) => {
  const { root, config, library } = await fixture(t);
  await writeFiles(config.resumeRepoDir, { 'application.pdf': 'local PDF' });
  const item = (await library.list()).items.find(({ kind }) => kind === 'loose');
  await library.trash(item.id);
  const bin = path.join(config.dataDir, 'resume-trash', item.id);
  const manifest = path.join(bin, 'item.json');
  const saved = await fs.readFile(manifest, 'utf8');
  const unapproved = path.join(root, 'unapproved');
  await fs.mkdir(unapproved);
  const origin = path.join(unapproved, 'application.pdf');
  const corrupt = JSON.parse(saved);
  corrupt.assets[0] = { root: unapproved, origin };
  await fs.writeFile(manifest, JSON.stringify(corrupt));
  await assert.rejects(library.restore(item.id), (error) =>
    error.statusCode === 409 && /outside the resume library/.test(error.message));
  await assert.rejects(fs.access(origin), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(bin, 'file-0'), 'utf8'), 'local PDF');
  await fs.writeFile(manifest, saved);
  assert.deepEqual((await library.restore(item.id)).trash, []);
});

test('restores a managed import with no cataloged assets left in its workspace', async (t) => {
  const { config, library } = await fixture(t);
  const imported = path.join(config.dataDir, 'resume', 'resume-123456-abcde');
  await writeFiles(imported, {
    'resume.tex': 'original editable source', 'resume.pdf': 'generated PDF',
    'original.pdf': 'original PDF', 'resume-import.json': JSON.stringify({ filename: 'Fictional.pdf' }),
  });
  const item = (await library.list()).items.find(({ name }) => name === 'Fictional.pdf');
  await library.trash(item.id);
  assert.deepEqual(await fs.readdir(imported), []);
  assert.ok((await library.restore(item.id)).items.some(({ id }) => id === item.id));
  assert.equal(await fs.readFile(path.join(imported, 'original.pdf'), 'utf8'), 'original PDF');
});

test('recovers an interrupted hard-link move and leaves unknown Trash files in place', async (t) => {
  const { config, library } = await fixture(t);
  await writeFiles(config.resumeRepoDir, { 'application.pdf': 'local PDF', 'application.tex': 'local source' });
  const item = (await library.list()).items.find(({ kind }) => kind === 'loose');
  await library.trash(item.id);
  const bin = path.join(config.dataDir, 'resume-trash', item.id);
  const manifest = JSON.parse(await fs.readFile(path.join(bin, 'item.json'), 'utf8'));
  const partiallyRestored = manifest.assets[0].origin;
  await fs.link(path.join(bin, 'file-0'), partiallyRestored);
  const unknown = path.join(bin, 'keep.txt');
  await fs.writeFile(unknown, 'unrelated');
  assert.deepEqual((await library.restore(item.id)).trash, []);
  assert.equal(await fs.readFile(path.join(config.resumeRepoDir, 'application.pdf'), 'utf8'), 'local PDF');
  assert.equal(await fs.readFile(path.join(config.resumeRepoDir, 'application.tex'), 'utf8'), 'local source');
  assert.deepEqual(await fs.readdir(bin), ['keep.txt']);
  await library.trash(item.id);
  await library.restore(item.id);
  assert.equal(await fs.readFile(unknown, 'utf8'), 'unrelated');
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

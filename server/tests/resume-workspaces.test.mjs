import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  discoverResumeWorkspaces,
  preserveLegacyOwnership,
  resumeItemId,
  revisionDirectories,
} from '../resume-workspaces.mjs';
import { TailorService } from '../tailor-service.mjs';

const SLUG = 'example-engineer';
const PDF_FILENAME = 'resume-example-engineer.pdf';
const MASTER = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\section{Experience}',
  '\\begin{itemize}',
  '\\item Documented project checks.',
  '\\end{itemize}',
  '\\end{document}',
  '',
].join('\n');

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paint-workspaces-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const bin = path.join(root, 'bin');
  await Promise.all([first, second].map(async (workspace) => {
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 'resume.tex'), MASTER);
  }));
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'pdflatex'), [
    '#!/bin/sh',
    'for source do :; done',
    'name="${source%.tex}"',
    'printf "fixture PDF\\n" > "$name.pdf"',
    'printf "Output written on %s.pdf (1 page, 12 bytes).\\n" "$name" > "$name.log"',
    '',
  ].join('\n'), { mode: 0o700 });
  const config = {
    dataDir: path.join(root, 'data'),
    resumeRepoDir: first,
    resumeLibraryRoots: [first, second],
    revisionsDir: path.join(root, 'revisions'),
    extraPathDirs: [bin], maxRepairAttempts: 0,
  };
  const registry = { get: () => ({ id: 'fake', label: 'Fake local agent' }) };
  const service = (workspace = first) => new TailorService({ config: { ...config, resumeRepoDir: workspace }, registry });
  return { root, first, second, config, service };
}

async function draft(workspace, { tex = MASTER, pdf = 'working PDF', activeVersion = 1, ...metadata } = {}) {
  const directory = path.join(workspace, 'tailored', SLUG);
  await fs.mkdir(directory, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(directory, 'resume.tex'), tex),
    fs.writeFile(path.join(directory, 'resume.pdf'), pdf),
    fs.writeFile(path.join(directory, 'metadata.json'), JSON.stringify({
      activeVersion, sourceUrl: 'https://example.test/posting', pdfFilename: PDF_FILENAME, ...metadata,
    })),
    fs.writeFile(path.join(directory, 'job.md'), '## Original Job Description\nExample posting.'),
  ]);
  return directory;
}

async function snapshot(directory, version, { tex = MASTER, pdf = 'working PDF' } = {}) {
  await fs.mkdir(directory, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(directory, 'v' + version + '.tex'), tex),
    fs.writeFile(path.join(directory, 'v' + version + '.pdf'), pdf),
    fs.writeFile(path.join(directory, 'v' + version + '.json'), JSON.stringify({ pdfFilename: PDF_FILENAME })),
  ]);
}

test('only approved and managed roots are discovered, with canonical stable IDs', async (t) => {
  const { root, config, first, second } = await fixture(t);
  const imports = path.join(config.dataDir, 'resume');
  const managed = path.join(imports, 'resume-123-example');
  const alias = path.join(root, 'alias');
  await fs.mkdir(managed, { recursive: true });
  await fs.writeFile(path.join(managed, 'resume.tex'), MASTER);
  await fs.writeFile(path.join(imports, 'standalone.pdf'), 'Standalone PDF');
  await fs.symlink(first, alias, 'dir');
  await fs.symlink(root, path.join(imports, 'resume-symlink'), 'dir');
  await fs.mkdir(path.join(imports, '.import-interrupted'));
  await fs.writeFile(path.join(imports, '.import-interrupted', 'resume.tex'), MASTER);

  assert.deepEqual(await discoverResumeWorkspaces({ ...config, resumeRepoDir: alias }), [first, second, imports, managed]);
  const id = resumeItemId('draft', first, SLUG);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.equal(id, resumeItemId('draft', first, SLUG));
  assert.notEqual(id, resumeItemId('draft', second, SLUG));
  assert.notEqual(id, resumeItemId('master', first, SLUG));
});

test('verified legacy snapshots remain read-only until an edit and keep numbering across workspaces', async (t) => {
  const { config, first, second, service } = await fixture(t);
  const firstDraft = await draft(first, { activeVersion: 2 });
  const originalDirectories = await revisionDirectories(config, SLUG);
  await snapshot(originalDirectories.legacyDir, 1, { pdf: 'first PDF' });
  await snapshot(originalDirectories.legacyDir, 2);
  const names = await fs.readdir(originalDirectories.legacyDir);
  const old = service();
  assert.deepEqual((await old.listRevisions(SLUG)).map(({ version }) => version), [1, 2]);
  assert.equal((await old.getTailoredDetails(SLUG)).jobDescription, 'Example posting.');
  assert.deepEqual(await fs.readdir(originalDirectories.legacyDir), names);
  await assert.rejects(fs.access(originalDirectories.scopedDir), { code: 'ENOENT' });

  const input = {
    agentId: 'fake',
    companyName: 'Example Company', companyManual: true,
    jobTitle: 'Engineer', jobTitleManual: true,
    jobDescription: 'The role involves checking documents and detail.',
    sourceUrl: 'https://example.test/posting',
    userPrompt: 'Rename the Experience section to Professional Experience',
  };
  const firstGeneration = await old.runTailorJob(input);
  assert.equal(firstGeneration.folderSlug, SLUG);
  assert.equal(firstGeneration.activeVersion, 3);
  assert.deepEqual(firstGeneration.revisions.map(({ version }) => version), [1, 2, 3]);
  assert.equal(await fs.readFile(path.join(originalDirectories.legacyDir, 'v1.pdf'), 'utf8'), 'first PDF');
  assert.match(await fs.readFile(path.join(originalDirectories.scopedDir, 'v3.tex'), 'utf8'), /Professional Experience/);
  const v3Meta = JSON.parse(await fs.readFile(path.join(originalDirectories.scopedDir, 'v3.json'), 'utf8'));
  assert.equal(v3Meta.sourceUrl, 'https://example.test/posting');

  const other = service(second);
  const secondGeneration = await other.runTailorJob(input);
  assert.equal(secondGeneration.folderSlug, SLUG);
  assert.equal(secondGeneration.activeVersion, 1);
  assert.deepEqual(secondGeneration.revisions.map(({ version }) => version), [1]);
  assert.equal(await other.resolveRevisionPdf(SLUG, 2), null);
  await assert.rejects(() => other.restoreRevision(SLUG, 2), /revision not found/i);

  const reopened = service();
  assert.equal((await reopened.getTailoredDetails(SLUG)).activeVersion, 3);
  const restored = await reopened.restoreRevision(SLUG, 1);
  assert.equal(restored.sourceUrl, 'https://example.test/posting');
  assert.equal(restored.activeVersion, 4);
  assert.equal(await fs.readFile(path.join(firstDraft, 'resume.pdf'), 'utf8'), 'first PDF');
  assert.deepEqual((await reopened.listRevisions(SLUG)).map(({ version }) => version), [1, 2, 3, 4]);

  await fs.rm(firstDraft, { recursive: true });
  assert.equal(await reopened.resolveRevisionPdf(SLUG, 1), null);
  assert.equal(await fs.readFile(path.join(originalDirectories.legacyDir, 'v1.pdf'), 'utf8'), 'first PDF');
});

test('unproven and ambiguous legacy history stays separate, including when a collision is removed', async (t) => {
  const { config, first, second, root, service } = await fixture(t);
  const { legacyDir } = await revisionDirectories(config, SLUG);
  await snapshot(legacyDir, 1);
  await draft(first, { pdf: 'unrelated PDF', wslDir: path.join(first, 'tailored', SLUG) });
  assert.equal((await revisionDirectories(config, SLUG)).legacyOwned, false);
  assert.deepEqual(await service().listRevisions(SLUG), []);

  await draft(first);
  const secondDraft = await draft(second, { pdf: 'different PDF' });
  assert.equal((await revisionDirectories(config, SLUG)).legacyOwned, false);
  assert.equal((await revisionDirectories({ ...config, resumeRepoDir: second }, SLUG)).legacyOwned, false);
  assert.equal(await service().resolveRevisionPdf(SLUG, 1), null);
  assert.equal((await preserveLegacyOwnership(config, SLUG, { freezeAmbiguous: true })).legacyOwned, false);
  await fs.rename(secondDraft, path.join(root, 'moved-draft'));
  assert.equal((await revisionDirectories(config, SLUG)).legacyOwned, false);
  assert.equal(await fs.readFile(path.join(legacyDir, 'v1.pdf'), 'utf8'), 'working PDF');
});

test('unsafe metadata names and symbolic archive paths cannot redirect reads or revision restores', async (t) => {
  const { config, first, root, service } = await fixture(t);
  const outside = path.join(root, 'outside.pdf');
  await fs.writeFile(outside, 'outside');
  const directory = await draft(first, { pdfFilename: '../../../outside.pdf' });
  assert.equal((await service().resolveHistoryPdf(SLUG)).pdfPath, path.join(directory, 'resume.pdf'));

  const { scopedDir } = await revisionDirectories(config, SLUG);
  await snapshot(scopedDir, 1);
  await fs.rm(path.join(scopedDir, 'v1.pdf'));
  await fs.symlink(outside, path.join(scopedDir, 'v1.pdf'));
  assert.equal(await service().resolveRevisionPdf(SLUG, 1), null);
  await assert.rejects(() => service().restoreRevision(SLUG, 1), /revision not found/i);
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside');

  await fs.rename(directory, path.join(root, 'other-draft'));
  await fs.symlink(path.join(root, 'other-draft'), directory, 'dir');
  assert.equal(await service().resolveHistoryPdf(SLUG), null);
  assert.deepEqual(await service().listHistory(), []);
});

test('a local draft with TeX but no PDF can be reopened for editing', async (t) => {
  const { first, service } = await fixture(t);
  const directory = await draft(first);
  await fs.rm(path.join(directory, 'resume.pdf'));
  const details = await service().getTailoredDetails(SLUG);
  assert.equal(details.hasPdf, false);
  assert.equal(details.pdfPath, null);
  assert.equal(details.downloadUrl, null);
  assert.equal(details.texPath, path.join(directory, 'resume.tex'));
  assert.equal(details.sourceUrl, 'https://example.test/posting');
  assert.equal(details.jobDescription, 'Example posting.');
});

test('getTailoredDetails falls back to Source in job.md when metadata.json omits sourceUrl', async (t) => {
  const { first, service } = await fixture(t);
  const directory = await draft(first, { sourceUrl: '' });
  await fs.writeFile(
    path.join(directory, 'job.md'),
    '# Example — Engineer\n\n**Source:** https://jobs.example.test/opening/7\n\n## Original Job Description\nExample posting.',
  );
  const details = await service().getTailoredDetails(SLUG);
  assert.equal(details.sourceUrl, 'https://jobs.example.test/opening/7');
});

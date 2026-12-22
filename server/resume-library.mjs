import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import {
  archivePdfFilename,
  discoverResumeWorkspaces,
  preserveLegacyOwnership,
  resumeItemId,
  resumeMasterId,
  revisionDirectories,
} from './resume-workspaces.mjs';
import { buildOutputNames, slugifySegment } from './slug.mjs';
import { isCommittedSnapshot, recoverArchivePublication } from './archive-publication.mjs';

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const ITEM_ID = /^[a-f0-9]{64}$/;
const KNOWN_MASTERS = new Set(['resume.tex', 'resume-parttime.tex']);
const PRIVATE_DIRECTORIES = new Set(['tailored', 'revisions', 'resume-trash', 'runtime', 'node_modules']);
const IMPORT_FILES = ['original.pdf', 'original.tex.txt', 'resume-import.json'];
const DRAFT_FILES = ['resume.tex', 'resume.pdf', 'resume.log', 'job.md', 'metadata.json'];
const SNAPSHOT_NAME = /^v([1-9]\d*)\.(pdf|tex|json)$/;

function failure(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

async function lstat(location) {
  try {
    return await fs.lstat(location);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function canonicalDirectory(location) {
  if (!location || !(await lstat(location))?.isDirectory()) return null;
  return fs.realpath(location);
}

async function safeStat(location, isDirectory = false) {
  const stat = await lstat(location);
  if (!(isDirectory ? stat?.isDirectory() : stat?.isFile()) || await fs.realpath(location) !== location) return null;
  return stat;
}

async function directoryEntries(location) {
  if (!location || !(await safeStat(location, true))) return [];
  return fs.readdir(location, { withFileTypes: true });
}

async function safeFile(directory, filename) {
  if (!filename || filename === '.' || filename === '..' || /[/\\\0]/.test(filename)) return null;
  const file = path.join(directory, filename);
  const stat = await safeStat(file);
  return stat ? { path: file, filename, modifiedAt: stat.mtime.toISOString(), size: stat.size } : null;
}

async function readMetadata(file) {
  if (!file || file.size > 2 * 1024 * 1024) return {};
  try {
    const value = JSON.parse(await fs.readFile(file.path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function displayText(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240) : '';
}

function safeHttpUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : '';
  } catch {
    return '';
  }
}

function dateOr(value, fallback) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return fallback;
}

function latestDate(files) {
  return files.filter(Boolean).map(({ modifiedAt }) => modifiedAt).sort().at(-1);
}

function archivePosition(positionSlug, sources) {
  const names = sources.map((source) => ({
    companyName: displayText(source.companyName),
    jobTitle: displayText(source.jobTitle),
  }));
  const known = names.find(({ companyName, jobTitle }) => companyName && jobTitle);
  if (known) {
    // File names are length-limited. Position identities must distinguish titles
    // that share the same file-name prefix across workspaces.
    const keyOptions = { fallback: '', maxLength: Infinity };
    const company = slugifySegment(known.companyName, { ...keyOptions, stripCorpSuffix: true });
    const role = slugifySegment(known.jobTitle, { ...keyOptions, stripTitleNoise: true });
    const positionKey = company && role ? `${company}:${role}` : JSON.stringify(
      [known.companyName, known.jobTitle].map((name) => name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')),
    );
    return { ...known, positionSlug, positionKey };
  }

  const partial = names.find(({ companyName, jobTitle }) => companyName || jobTitle) || {};
  const { companySlug, jobTitleSlug } = buildOutputNames(partial.companyName, partial.jobTitle);
  const [first, ...rest] = positionSlug.split('-').filter(Boolean);
  const company = partial.jobTitle && positionSlug.endsWith('-' + jobTitleSlug)
    ? positionSlug.slice(0, -jobTitleSlug.length - 1) : first;
  const role = partial.companyName && positionSlug.startsWith(companySlug + '-')
    ? positionSlug.slice(companySlug.length + 1) : rest.join('-');
  const human = (slug) => slug.split('-').filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
  return {
    positionSlug,
    positionKey: null,
    companyName: partial.companyName || human(company),
    jobTitle: partial.jobTitle || human(role) || 'Position',
  };
}

async function readJobHeadline(file) {
  if (!file || file.size > 2 * 1024 * 1024) return {};
  const contents = await fs.readFile(file.path, 'utf8').catch(() => '');
  const heading = /^\uFEFF?# ([^\r\n]+?) — ([^\r\n]+)\r?(?:\n|$)/u.exec(contents);
  const idx = contents.indexOf('## Original Job Description');
  const header = idx === -1 ? contents : contents.slice(0, idx);
  const source = /^\*\*Source:\*\*[ \t]*([^\r\n]+)/mu.exec(header);
  const sourceUrl = source ? safeHttpUrl(source[1]) : '';
  return {
    ...(heading ? { companyName: heading[1], jobTitle: heading[2] } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

async function readPositionSnapshot(versions, positionSlug) {
  let partial = {};
  let sourceUrl = '';
  for (const { files, version } of versions.toReversed()) {
    const metadata = await readMetadata(files.json);
    if ((metadata.version !== undefined && metadata.version !== version) ||
        (metadata.folderSlug !== undefined && metadata.folderSlug !== positionSlug)) continue;
    if (!sourceUrl) sourceUrl = safeHttpUrl(metadata.sourceUrl);
    if (displayText(metadata.companyName) && displayText(metadata.jobTitle)) {
      return { ...metadata, ...(sourceUrl ? { sourceUrl } : {}) };
    }
    if (!partial.companyName && !partial.jobTitle &&
        (displayText(metadata.companyName) || displayText(metadata.jobTitle))) partial = metadata;
  }
  return sourceUrl ? { ...partial, sourceUrl } : partial;
}

async function looseFiles(workspace, blockedRoots) {
  const pairs = new Map();
  const pending = [workspace];
  while (pending.length) {
    const directory = pending.pop();
    const entries = (await directoryEntries(directory)).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        const child = path.join(directory, entry.name);
        if (!blockedRoots.has(child) && !PRIVATE_DIRECTORIES.has(entry.name.toLowerCase())) pending.push(child);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name);
      const type = extension.slice(1).toLowerCase();
      if (type !== 'pdf' && type !== 'tex') continue;
      const file = await safeFile(directory, entry.name);
      if (!file) continue;
      const relativeStem = path.relative(workspace, file.path.slice(0, -extension.length));
      if (!pairs.has(relativeStem)) pairs.set(relativeStem, { files: {}, assets: [] });
      const pair = pairs.get(relativeStem);
      if (!pair.files[type] || extension === '.' + type) pair.files[type] = file;
      pair.assets.push(file);
    }
  }
  return pairs;
}

async function snapshotFiles(directory) {
  const versions = new Map();
  for (const entry of await directoryEntries(directory)) {
    const match = entry.isFile() && SNAPSHOT_NAME.exec(entry.name);
    if (!match) continue;
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number)) continue;
    const file = await safeFile(directory, entry.name);
    if (!file) continue;
    if (!versions.has(number)) versions.set(number, { version: number, files: {} });
    versions.get(number).files[match[2]] = file;
  }
  const recognized = [...versions.values()].filter(({ files }) => files.pdf || files.tex).sort((a, b) => a.version - b.version);
  return {
    versions: recognized,
    assets: recognized.flatMap(({ files }) => Object.values(files)),
  };
}

async function optionalRevisionDirectories(config, folderSlug, workspaces) {
  try {
    return await revisionDirectories(config, folderSlug, { workspaces });
  } catch (error) {
    if (error.message !== 'Resume archive path is not a local directory.') throw error;
    return {};
  }
}

function publicItem(item) {
  const { id, kind, name, filename, companyName, jobTitle, workspaceLabel, updatedAt, active,
    canLoad, canDelete, files, versions, activeVersion, positionSlug, positionKey, sourceUrl } = item;
  return { id, kind, name, filename, companyName, jobTitle, workspaceLabel, updatedAt, active, canLoad, canDelete,
    ...(kind === 'draft' && { masterId: item.masterId }),
    ...(kind === 'master' && { importedAt: item.importedAt, previous: item.previous,
      draftCount: item.draftCount, canQuickDelete: item.canQuickDelete }),
    positionSlug, positionKey, sourceUrl: sourceUrl || '',
    hasPdf: Boolean(files.pdf), hasTex: Boolean(files.tex),
    versions: versions.map(({ version, files: row }) => ({ version, hasPdf: Boolean(row.pdf), hasTex: Boolean(row.tex) })),
    activeVersion,
  };
}

function workspaceLabel(workspace, active, managed) {
  return active ? 'Current resume workspace' : managed ? 'Earlier import' : displayText(path.basename(workspace));
}

// A user-supplied master can also be named resume.tex. Quick deletion only
// applies to files from a recognized import, never the directory itself.
function isManagedMaster(item) {
  const folder = path.basename(item.workspace);
  if (!item.importedAt || item.stem !== 'resume' ||
      !/^(?:resume-\d+-[0-9a-f]+|[a-z0-9][a-z0-9-]*-\d{4}-\d{2}-\d{2}-[0-9a-f]{4})$/i.test(folder)) return false;
  const original = /\.tex$/i.test(item.name) ? 'original.tex.txt' : 'original.pdf';
  const allowed = new Set(['resume.tex', 'resume.pdf', 'resume-import.json', original]);
  return item.assets.some(({ filename }) => filename === original) &&
    item.assets.every(({ filename }) => allowed.has(filename));
}

async function scanWorkspace(workspace, { activeWorkspace, importsRoot, archiveRoot, config, workspaces, blockedRoots }) {
  const current = workspace === activeWorkspace;
  const managed = path.dirname(workspace) === importsRoot || (path.dirname(workspace) === archiveRoot &&
    Boolean(await safeFile(workspace, 'resume-import.json')));
  const label = workspaceLabel(workspace, current, managed);
  const pairs = await looseFiles(workspace, blockedRoots);
  const preferred = [...pairs.values()].filter(({ files }) => files.tex?.filename.endsWith('.tex') &&
      path.dirname(files.tex.path) === workspace)
    .sort((a, b) => Number(b.files.tex.filename === 'resume.tex') - Number(a.files.tex.filename === 'resume.tex') ||
      a.files.tex.filename.localeCompare(b.files.tex.filename))[0]?.files.tex.filename;
  const activeFilename = current && config.resumeConfigured
    ? config.resumeMasterFilename || preferred
    : null;
  // A file dropped in the first-run inbox still needs to pass through import.
  // Keep treating known files in configured or previously approved roots as masters.
  const approved = [config.resumeExplicitRoot, ...(config.resumeLibraryRoots || [])].filter(Boolean);
  const recognizeKnownMasters = workspace !== importsRoot ||
    (current && (config.resumeConfigured || config.resumeMasterFilename)) ||
    (await Promise.all(approved.map((root) => fs.realpath(root).catch(() => null)))).includes(workspace);
  const items = [];
  const masters = new Set();
  for (const [stem, { files, assets }] of pairs) {
    // The original uploaded PDF is represented by its editable imported master.
    if (managed && stem === 'original' && pairs.get('resume')?.files.tex) continue;
    const topLevelTex = files.tex && path.dirname(files.tex.path) === workspace;
    const active = Boolean(topLevelTex && files.tex.filename === activeFilename);
    const id = resumeItemId('source', workspace, stem);
    const previous = Boolean(topLevelTex && !active && id === config.previousMasterId);
    const master = topLevelTex && (active || previous || (recognizeKnownMasters && KNOWN_MASTERS.has(files.tex.filename)));
    const kind = master ? 'master' : 'loose';
    const imported = managed && master && stem === 'resume';
    const importAssets = imported
      ? (await Promise.all(IMPORT_FILES.map((name) => safeFile(workspace, name)))).filter(Boolean)
      : [];
    const meta = await readMetadata(importAssets.find(({ filename }) => filename === 'resume-import.json'));
    const filename = files.tex?.filename || files.pdf.filename;
    const containingFolder = path.dirname(stem);
    const sourceLabel = containingFolder === '.' ? label : `${label} · ${displayText(containingFolder)}`;
    const originalName = typeof meta.filename === 'string' && !/[/\\]/.test(meta.filename) && displayText(meta.filename);
    const importedAt = originalName && dateOr(meta.importedAt, null);
    if (master) masters.add(files.tex.filename);
    items.push({
      id, kind, workspace, stem, files, previous, importedAt: importedAt || undefined,
      assets: [...assets, ...importAssets], versions: [], active, canLoad: true, canDelete: true,
      updatedAt: dateOr(meta.importedAt, latestDate(assets)),
      name: originalName || filename, filename, workspaceLabel: sourceLabel,
      masterFilename: master ? files.tex.filename : undefined,
    });
  }

  const tailoredRoot = path.join(workspace, 'tailored');
  let unresolvedDraft = false;
  for (const entry of await directoryEntries(tailoredRoot)) {
    if (!entry.isDirectory() || !SLUG.test(entry.name)) continue;
    const folderSlug = entry.name;
    const directory = path.join(tailoredRoot, folderSlug);
    if (!(await safeStat(directory, true))) continue;
    const recovered = await recoverArchivePublication(directory).then(() => true, () => false);
    if (!recovered) {
      unresolvedDraft = true;
      continue;
    }
    const canonicalPdfName = `resume-${folderSlug}.pdf`;
    const metadata = await readMetadata(await safeFile(directory, 'metadata.json'));
    const namedPdf = archivePdfFilename(metadata.pdfFilename, canonicalPdfName);
    const tex = await safeFile(directory, 'resume.tex');
    const pdf = await safeFile(directory, namedPdf) ||
      (namedPdf === canonicalPdfName ? null : await safeFile(directory, canonicalPdfName)) ||
      await safeFile(directory, 'resume.pdf');
    if (!tex && !pdf) {
      const id = resumeItemId('draft', workspace, folderSlug);
      if (await lstat(path.join(config.dataDir, 'review-candidates', id + '.json'))) unresolvedDraft = true;
      continue;
    }
    const files = { tex, pdf };
    const assets = (await Promise.all([...new Set([...DRAFT_FILES, canonicalPdfName, namedPdf])]
      .map((name) => safeFile(directory, name)))).filter(Boolean);
    const revisions = await optionalRevisionDirectories({ ...config, resumeRepoDir: workspace }, folderSlug, workspaces);
    const scoped = await snapshotFiles(revisions.scopedDir);
    const legacy = revisions.legacyOwned ? await snapshotFiles(revisions.legacyDir) : { versions: [], assets: [] };
    const visibleScoped = (await Promise.all(scoped.versions.map(async (version) =>
      isCommittedSnapshot(await readMetadata(version.files.json), metadata) ? version : null))).filter(Boolean);
    const versions = [...new Map([...legacy.versions, ...visibleScoped].map((version) => [version.version, version])).values()]
      .sort((a, b) => a.version - b.version);
    const source = metadata.folderSlug === undefined || metadata.folderSlug === folderSlug ? metadata : {};
    const positionSources = [source];
    let sourceUrl = safeHttpUrl(source.sourceUrl);
    if (!displayText(source.companyName) || !displayText(source.jobTitle) || !sourceUrl) {
      const jobInfo = await readJobHeadline(assets.find(({ filename }) => filename === 'job.md'));
      if (!sourceUrl) sourceUrl = safeHttpUrl(jobInfo.sourceUrl);
      if (!displayText(source.companyName) || !displayText(source.jobTitle)) {
        positionSources.push(jobInfo);
      }
      if (!positionSources.some(({ companyName, jobTitle }) => displayText(companyName) && displayText(jobTitle)) || !sourceUrl) {
        const snapshotInfo = await readPositionSnapshot(versions, folderSlug);
        if (!sourceUrl) sourceUrl = safeHttpUrl(snapshotInfo.sourceUrl);
        if (!positionSources.some(({ companyName, jobTitle }) => displayText(companyName) && displayText(jobTitle))) {
          positionSources.push(snapshotInfo);
        }
      }
    }
    const position = archivePosition(folderSlug, positionSources);
    const namedMaster = typeof metadata.masterUsed === 'string' && metadata.masterUsed.endsWith('.tex') &&
      await safeFile(workspace, metadata.masterUsed);
    const masterFilename = namedMaster?.filename ??
      (metadata.masterUsed === undefined && masters.size === 1 ? [...masters][0] : undefined);
    items.push({
      id: resumeItemId('draft', workspace, folderSlug), kind: 'draft', workspace, folderSlug, files,
      masterId: resumeMasterId(workspace, masterFilename),
      assets: [...assets, ...scoped.assets, ...legacy.assets],
      name: `${position.companyName} · ${position.jobTitle}`,
      filename: pdf?.filename || tex.filename, ...position, sourceUrl, workspaceLabel: label,
      updatedAt: dateOr(metadata.updatedAt, dateOr(metadata.createdAt, latestDate(assets))),
      active: false, canLoad: Boolean(tex && masterFilename), canDelete: true, masterFilename, versions,
      activeVersion: Number.isSafeInteger(metadata.activeVersion) && metadata.activeVersion > 0 ? metadata.activeVersion : versions.at(-1)?.version,
      legacyDirectory: revisions.legacyOwned ? revisions.legacyDir : undefined,
    });
  }
  const drafts = items.filter(({ kind }) => kind === 'draft');
  for (const item of items) {
    // A custom top-level master can outlive several imports. Its drafts still
    // reference it by ID even after another file becomes the previous master.
    if (item.kind === 'loose' && item.files.tex && path.dirname(item.files.tex.path) === workspace &&
        drafts.some(({ masterId }) => masterId === item.id)) {
      item.kind = 'master';
      item.masterFilename = item.files.tex.filename;
    }
    if (item.kind !== 'master') continue;
    item.draftCount = drafts.filter(({ masterId }) => masterId === item.id || !masterId).length;
    const inUse = item.draftCount > 0 || unresolvedDraft;
    // Older clients send an ordinary delete request without previousMasterOf.
    if (!item.active && inUse) item.canDelete = false;
    item.canQuickDelete = item.previous && !inUse && isManagedMaster(item);
  }
  return items;
}

async function moveFile(from, to) {
  if (!(await safeStat(from)) || !(await safeStat(path.dirname(to), true))) {
    throw failure('A local resume file or folder changed. Refresh the library and try again.', 409);
  }
  // A hard link claims the target without overwriting. Some user workspaces
  // are on a different volume, where an exclusive copy has the same property.
  try {
    await fs.link(from, to);
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP'].includes(error.code)) throw error;
    await fs.copyFile(from, to, constants.COPYFILE_EXCL);
  }
  try {
    await fs.unlink(from);
  } catch (error) {
    await fs.unlink(to);
    throw error;
  }
}

export class ResumeLibrary {
  constructor({ config, activateMaster }) {
    this.config = config;
    this.activateMaster = activateMaster;
  }

  async #catalog() {
    const [workspaces, activeWorkspace, importsRoot, archiveRoot, revisionsRoot, dataRoot] = await Promise.all([
      discoverResumeWorkspaces(this.config),
      fs.realpath(this.config.resumeRepoDir).catch(() => null),
      canonicalDirectory(path.join(this.config.dataDir, 'resume')),
      canonicalDirectory(this.config.resumeArchiveRoot),
      canonicalDirectory(this.config.revisionsDir),
      canonicalDirectory(this.config.dataDir),
    ]);
    const config = { ...this.config, revisionsDir: revisionsRoot || this.config.revisionsDir };
    const blockedRoots = new Set([...workspaces, dataRoot, importsRoot, revisionsRoot]);
    const context = { activeWorkspace, importsRoot, archiveRoot, config, workspaces, blockedRoots };
    const items = (await Promise.all(workspaces.map((workspace) => scanWorkspace(workspace, context)))).flat();
    const ownedLegacy = new Set(items.map(({ legacyDirectory }) => legacyDirectory).filter(Boolean));
    for (const entry of await directoryEntries(revisionsRoot)) {
      if (!entry.isDirectory() || !SLUG.test(entry.name)) continue;
      const directory = path.join(revisionsRoot, entry.name);
      if (ownedLegacy.has(directory)) continue;
      const { versions, assets } = await snapshotFiles(directory);
      const latest = versions.at(-1);
      if (!latest) continue;
      const files = {
        pdf: versions.findLast((version) => version.files.pdf)?.files.pdf,
        tex: versions.findLast((version) => version.files.tex)?.files.tex,
      };
      const filename = `resume-${entry.name}${files.pdf ? '.pdf' : '.tex'}`;
      const snapshot = await readPositionSnapshot(versions, entry.name);
      const position = archivePosition(entry.name, [snapshot]);
      items.push({
        id: resumeItemId('legacy', revisionsRoot, entry.name),
        kind: 'legacy', name: `${position.companyName} · ${position.jobTitle}`, filename, files, versions,
        ...position, sourceUrl: safeHttpUrl(snapshot.sourceUrl), legacyDirectory: directory,
        updatedAt: latestDate(assets), active: false, canLoad: false, canDelete: true,
        activeVersion: latest.version, workspaceLabel: 'Unlinked revisions',
      });
    }
    return { items, workspaces };
  }

  async list() {
    const { items } = await this.#catalog();
    return {
      items: items.sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt.localeCompare(a.updatedAt) ||
        a.name.localeCompare(b.name)).map(publicItem),
    };
  }

  async lookup(id) {
    if (!ITEM_ID.test(id)) return null;
    return (await this.#catalog()).items.find((item) => item.id === id) || null;
  }

  async asset(id, type, version) {
    if (type !== 'pdf' && type !== 'tex') return null;
    const item = await this.lookup(id);
    if (!item) return null;
    const selected = version == null ? null : item.versions.find((entry) => entry.version === Number(version));
    const isCurrentWithoutSnapshot = !selected && item.kind === 'draft' && Number(version) === item.activeVersion;
    const file = version == null || isCurrentWithoutSnapshot ? item.files[type] : selected?.files[type];
    if (!file || !(await safeStat(file.path))) return null;
    return { path: file.path, filename: item.kind === 'legacy' && version == null
      ? item.filename.replace(/\.(?:pdf|tex)$/i, '.' + type)
      : selected ? item.filename.replace(/\.(?:pdf|tex)$/i, `-v${selected.version}.${type}`) : file.filename };
  }

  async #legacyDeletionAssets(item) {
    const [revisionsDir, workspaces] = await Promise.all([
      canonicalDirectory(this.config.revisionsDir),
      discoverResumeWorkspaces(this.config),
    ]);
    const directory = revisionsDir && path.join(revisionsDir, item.positionSlug);
    if (directory !== item.legacyDirectory || !(await safeStat(directory, true))) {
      throw failure('The legacy archive is no longer available. Refresh the library and try again.', 409);
    }
    try {
      for (const resumeRepoDir of workspaces) {
        const { legacyOwned } = await revisionDirectories({ ...this.config, resumeRepoDir, revisionsDir },
          item.positionSlug, { workspaces });
        if (legacyOwned) throw failure('This archive is now linked to a draft. Refresh the library and try again.', 409);
      }
    } catch (error) {
      if (error.message !== 'Resume archive path is not a local directory.') throw error;
      throw failure('Could not verify the legacy archive ownership. Its files were kept.', 409);
    }
    const { assets } = await snapshotFiles(directory);
    if (!assets.length) throw failure('The legacy archive no longer has resume versions.', 409);
    return assets;
  }

  async delete(id, { replacementId, previousMasterOf } = {}) {
    const { items, workspaces } = await this.#catalog();
    const item = items.find((entry) => entry.id === id);
    if (!item) throw failure('The resume was not found. Refresh the library and try again.', 404);
    if (previousMasterOf !== undefined && (!item.canQuickDelete || item.kind !== 'master' ||
        !items.some((entry) => entry.active && entry.id === previousMasterOf))) {
      throw failure('The previous master changed or is still needed by saved drafts. Both resumes were kept.', 409);
    }
    if (!item.canDelete) throw failure(item.kind === 'master'
      ? 'This master is still needed by a saved draft or pending preview.'
      : 'This resume is available for preview and export.', 409);
    let replacement;
    if (item.active) {
      replacement = items.find((entry) => entry.id === replacementId && entry.id !== item.id && entry.kind === 'master' && entry.files.tex);
      if (!replacement || !this.activateMaster) throw failure('Select another editable master before deleting the active master.', 409);
    }
    if (item.kind === 'draft') {
      try {
        await preserveLegacyOwnership({ ...this.config, resumeRepoDir: item.workspace }, item.folderSlug, { workspaces, freezeAmbiguous: true });
      } catch (error) {
        if (error.message !== 'Resume archive path is not a local directory.') throw error;
      }
    }
    await fs.mkdir(this.config.dataDir, { recursive: true, mode: 0o700 });
    const dataDir = await canonicalDirectory(this.config.dataDir);
    if (!dataDir) throw failure('Could not prepare a safe local folder for deletion.', 500);
    const assets = item.kind === 'legacy' ? await this.#legacyDeletionAssets(item) : item.assets;
    const directory = await fs.mkdtemp(path.join(dataDir, '.delete-resume-'));
    const origins = [...new Set(assets.map(({ path: filename }) => filename))];
    const files = origins.map((origin, index) => ({ origin, stored: path.join(directory, `file-${index}`) }));
    const journal = path.join(directory, 'files.json');
    const moved = [];
    try {
      // The plan is kept only for recovery if the original files cannot be put back.
      await fs.writeFile(journal, JSON.stringify(origins) + '\n', { flag: 'wx', mode: 0o600 });
      for (const { origin, stored } of files) {
        await moveFile(origin, stored);
        moved.push({ origin, stored });
      }
      if (replacement) await this.activateMaster(replacement);
    } catch (error) {
      await this.#rollback(moved, directory);
      await fs.rm(journal, { force: true });
      await fs.rmdir(directory);
      if (error.statusCode) throw error;
      throw failure('Could not delete the resume. The original files were kept.', 500);
    }
    try {
      await Promise.all(moved.map(({ stored }) => fs.unlink(stored)));
      await fs.unlink(journal);
      await fs.rmdir(directory);
    } catch {
      throw failure('The resume was removed from the library, but temporary deletion files could not be cleaned up.', 500);
    }
    return this.list();
  }

  async #rollback(moved, directory) {
    let incomplete = false;
    for (const { origin, stored } of moved.reverse()) {
      try {
        await moveFile(stored, origin);
      } catch {
        incomplete = true;
      }
    }
    if (incomplete) throw failure(`Deletion was interrupted. Some files remain in ${path.basename(directory)} for recovery.`, 500);
  }
}

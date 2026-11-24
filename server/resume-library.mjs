import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import {
  archivePdfFilename,
  discoverResumeWorkspaces,
  preserveLegacyOwnership,
  resumeItemId,
  revisionDirectories,
} from './resume-workspaces.mjs';

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const ITEM_ID = /^[a-f0-9]{64}$/;
const KNOWN_MASTERS = new Set(['resume.tex', 'resume-parttime.tex']);
const PRIVATE_DIRECTORIES = new Set(['tailored', 'revisions', 'resume-trash', 'runtime', 'node_modules']);
const MANAGED_IMPORT_NAME = /^resume-[a-z0-9][a-z0-9-]*$/i;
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

function isInside(root, location) {
  const relative = path.relative(root, location);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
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

function dateOr(value, fallback) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return fallback;
}

function latestDate(files) {
  return files.filter(Boolean).map(({ modifiedAt }) => modifiedAt).sort().at(-1);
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
  const assets = [];
  for (const entry of await directoryEntries(directory)) {
    const match = entry.isFile() && SNAPSHOT_NAME.exec(entry.name);
    if (!match) continue;
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number)) continue;
    const file = await safeFile(directory, entry.name);
    if (!file) continue;
    if (!versions.has(number)) versions.set(number, { version: number, files: {} });
    versions.get(number).files[match[2]] = file;
    assets.push(file);
  }
  return {
    versions: [...versions.values()].filter(({ files }) => files.pdf || files.tex).sort((a, b) => a.version - b.version),
    assets,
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
    canLoad, canDelete, files, versions, activeVersion } = item;
  return { id, kind, name, filename, companyName, jobTitle, workspaceLabel, updatedAt, active, canLoad, canDelete,
    hasPdf: Boolean(files.pdf), hasTex: Boolean(files.tex),
    versions: versions.map(({ version, files: row }) => ({ version, hasPdf: Boolean(row.pdf), hasTex: Boolean(row.tex) })),
    activeVersion,
  };
}

function workspaceLabel(workspace, active, managed) {
  return active ? 'Current resume workspace' : managed ? 'Earlier import' : displayText(path.basename(workspace));
}

async function scanWorkspace(workspace, { activeWorkspace, importsRoot, config, workspaces, blockedRoots }) {
  const current = workspace === activeWorkspace;
  const managed = importsRoot && path.dirname(workspace) === importsRoot;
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
    const master = topLevelTex && (active || (recognizeKnownMasters && KNOWN_MASTERS.has(files.tex.filename)));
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
    if (master) masters.add(files.tex.filename);
    items.push({
      id: resumeItemId('source', workspace, stem), kind, workspace, stem, files,
      assets: [...assets, ...importAssets], versions: [], active, canLoad: true, canDelete: true,
      updatedAt: dateOr(meta.importedAt, latestDate(assets)),
      name: originalName || filename, filename, workspaceLabel: sourceLabel,
      masterFilename: master ? files.tex.filename : undefined,
    });
  }

  const tailoredRoot = path.join(workspace, 'tailored');
  for (const entry of await directoryEntries(tailoredRoot)) {
    if (!entry.isDirectory() || !SLUG.test(entry.name)) continue;
    const folderSlug = entry.name;
    const directory = path.join(tailoredRoot, folderSlug);
    if (!(await safeStat(directory, true))) continue;
    const canonicalPdfName = `resume-${folderSlug}.pdf`;
    const metadata = await readMetadata(await safeFile(directory, 'metadata.json'));
    const namedPdf = archivePdfFilename(metadata.pdfFilename, canonicalPdfName);
    const tex = await safeFile(directory, 'resume.tex');
    const pdf = await safeFile(directory, namedPdf) ||
      (namedPdf === canonicalPdfName ? null : await safeFile(directory, canonicalPdfName)) ||
      await safeFile(directory, 'resume.pdf');
    if (!tex && !pdf) continue;
    const files = { tex, pdf };
    const assets = (await Promise.all([...new Set([...DRAFT_FILES, canonicalPdfName, namedPdf])]
      .map((name) => safeFile(directory, name)))).filter(Boolean);
    const revisions = await optionalRevisionDirectories({ ...config, resumeRepoDir: workspace }, folderSlug, workspaces);
    const scoped = await snapshotFiles(revisions.scopedDir);
    const legacy = revisions.legacyOwned ? await snapshotFiles(revisions.legacyDir) : { versions: [], assets: [] };
    const versions = [...new Map([...legacy.versions, ...scoped.versions].map((version) => [version.version, version])).values()]
      .sort((a, b) => a.version - b.version);
    const companyName = displayText(metadata.companyName);
    const jobTitle = displayText(metadata.jobTitle);
    const namedMaster = typeof metadata.masterUsed === 'string' && metadata.masterUsed.endsWith('.tex') &&
      await safeFile(workspace, metadata.masterUsed);
    const masterFilename = namedMaster?.filename ??
      (metadata.masterUsed === undefined && masters.size === 1 ? [...masters][0] : undefined);
    items.push({
      id: resumeItemId('draft', workspace, folderSlug), kind: 'draft', workspace, folderSlug, files,
      assets: [...assets, ...scoped.assets, ...legacy.assets],
      name: [companyName, jobTitle].filter(Boolean).join(' · ') || canonicalPdfName,
      filename: pdf?.filename || tex.filename, companyName, jobTitle, workspaceLabel: label,
      updatedAt: dateOr(metadata.updatedAt, dateOr(metadata.createdAt, latestDate(assets))),
      active: false, canLoad: Boolean(tex && masterFilename), canDelete: true, masterFilename, versions,
      activeVersion: Number.isSafeInteger(metadata.activeVersion) && metadata.activeVersion > 0 ? metadata.activeVersion : versions.at(-1)?.version,
      legacyDirectory: revisions.legacyOwned ? revisions.legacyDir : undefined,
    });
  }
  return items;
}

function publicTrash({ id, kind, name, deletedAt }) {
  return { id, kind, name, deletedAt };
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

function sameFile(first, second) {
  return Boolean(first?.isFile() && second?.isFile() && first.dev === second.dev && first.ino === second.ino);
}

async function clearTrashManifest(directory) {
  await fs.rm(path.join(directory, 'item.json'), { force: true });
  await fs.rmdir(directory).catch((error) => {
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error;
  });
}

export class ResumeLibrary {
  constructor({ config, activateMaster }) {
    this.config = config;
    this.activateMaster = activateMaster;
  }

  async #catalog() {
    const [workspaces, activeWorkspace, importsRoot, revisionsRoot, dataRoot] = await Promise.all([
      discoverResumeWorkspaces(this.config),
      fs.realpath(this.config.resumeRepoDir).catch(() => null),
      canonicalDirectory(path.join(this.config.dataDir, 'resume')),
      canonicalDirectory(this.config.revisionsDir),
      canonicalDirectory(this.config.dataDir),
    ]);
    const config = { ...this.config, revisionsDir: revisionsRoot || this.config.revisionsDir };
    const blockedRoots = new Set([...workspaces, dataRoot, importsRoot, revisionsRoot]);
    const context = { activeWorkspace, importsRoot, config, workspaces, blockedRoots };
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
      items.push({
        id: resumeItemId('legacy', revisionsRoot, entry.name),
        kind: 'legacy', name: filename, filename, files, versions,
        updatedAt: latestDate(assets), active: false, canLoad: false, canDelete: false,
        activeVersion: latest.version, workspaceLabel: 'Unlinked revisions',
      });
    }
    return { items, workspaces };
  }

  async #trashRoot(create = false) {
    if (create) await fs.mkdir(this.config.dataDir, { recursive: true, mode: 0o700 });
    const dataDir = await canonicalDirectory(this.config.dataDir);
    if (!dataDir) return null;
    const root = path.join(dataDir, 'resume-trash');
    if (create) await fs.mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await safeStat(root, true))) {
      if (create) throw failure('Could not create a safe local resume trash folder.', 500);
      return null;
    }
    return root;
  }

  async #trashManifest(root, id) {
    if (!root || !ITEM_ID.test(id)) return null;
    const directory = path.join(root, id);
    if (!(await safeStat(directory, true))) return null;
    const record = await readMetadata(await safeFile(directory, 'item.json'));
    if (record.id !== id || !['master', 'draft', 'loose'].includes(record.kind) ||
        typeof record.name !== 'string' || typeof record.deletedAt !== 'string' ||
        !Array.isArray(record.assets) || !record.assets.length ||
        record.assets.some((entry, index) =>
          !entry || typeof entry.origin !== 'string' || typeof entry.root !== 'string' ||
          !path.isAbsolute(entry.root) || path.normalize(entry.root) !== entry.root ||
          !path.isAbsolute(entry.origin) || path.normalize(entry.origin) !== entry.origin ||
          !isInside(entry.root, entry.origin) || record.assets.findIndex((asset) => asset?.origin === entry.origin) !== index)) {
      return null;
    }
    return { ...record, directory };
  }

  async #verifyRestoreRoots(record) {
    const [workspaces, revisionsRoot, importsRoot] = await Promise.all([
      discoverResumeWorkspaces(this.config),
      canonicalDirectory(this.config.revisionsDir),
      canonicalDirectory(path.join(this.config.dataDir, 'resume')),
    ]);
    const approved = new Set(workspaces);
    if (revisionsRoot && record.kind === 'draft') approved.add(revisionsRoot);
    for (const root of new Set(record.assets.map((asset) => asset.root))) {
      // A managed import can be empty after its only source was trashed.
      const managedImport = importsRoot && path.dirname(root) === importsRoot && MANAGED_IMPORT_NAME.test(path.basename(root));
      if ((!approved.has(root) && !managedImport) || !(await safeStat(root, true))) {
        throw failure('The original resume folder is unavailable or outside the resume library. The files are still in Trash.', 409);
      }
    }
  }

  async list() {
    const [{ items }, root] = await Promise.all([this.#catalog(), this.#trashRoot()]);
    const trash = [];
    for (const entry of await directoryEntries(root)) {
      if (!entry.isDirectory()) continue;
      const record = await this.#trashManifest(root, entry.name);
      if (record) trash.push(publicTrash(record));
    }
    return {
      items: items.sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAt.localeCompare(a.updatedAt) ||
        a.name.localeCompare(b.name)).map(publicItem),
      trash: trash.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)),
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
    const file = version == null ? item.files[type] : selected?.files[type];
    if (!file || !(await safeStat(file.path))) return null;
    return { path: file.path, filename: item.kind === 'legacy' && version == null
      ? item.filename.replace(/\.(?:pdf|tex)$/i, '.' + type)
      : selected ? item.filename.replace(/\.(?:pdf|tex)$/i, `-v${selected.version}.${type}`) : file.filename };
  }

  async trash(id, { replacementId } = {}) {
    const { items, workspaces } = await this.#catalog();
    const item = items.find((entry) => entry.id === id);
    if (!item) throw failure('The resume was not found. Refresh the library and try again.', 404);
    if (!item.canDelete) throw failure('Unlinked revisions are available for preview and export.', 409);
    let replacement;
    if (item.active) {
      replacement = items.find((entry) => entry.id === replacementId && entry.id !== item.id && entry.kind === 'master' && entry.files.tex);
      if (!replacement || !this.activateMaster) throw failure('Select another editable master before moving the active master to Trash.', 409);
    }
    if (item.kind === 'draft') {
      try {
        await preserveLegacyOwnership({ ...this.config, resumeRepoDir: item.workspace }, item.folderSlug, { workspaces, freezeAmbiguous: true });
      } catch (error) {
        if (error.message !== 'Resume archive path is not a local directory.') throw error;
      }
    }
    const revisionsRoot = await canonicalDirectory(this.config.revisionsDir);
    const assets = [...new Set(item.assets.map((file) => file.path))].map((origin) => ({
      origin, root: isInside(item.workspace, origin) ? item.workspace : revisionsRoot,
    }));
    const root = await this.#trashRoot(true);
    const directory = path.join(root, id);
    try {
      await fs.mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!(await safeStat(directory, true)) || await lstat(path.join(directory, 'item.json'))) {
        throw failure('This resume is already in Trash. Restore it before moving a new copy.', 409);
      }
    }
    const record = { id, kind: item.kind, name: item.name, deletedAt: new Date().toISOString(), assets };
    const journal = await fs.open(path.join(directory, 'item.json'), 'wx', 0o600);
    const moved = [];
    try {
      try {
        await journal.writeFile(JSON.stringify(record) + '\n');
      } finally {
        await journal.close();
      }
      for (const [index, { origin }] of assets.entries()) {
        const stored = path.join(directory, `file-${index}`);
        await moveFile(origin, stored);
        moved.push({ origin, stored });
      }
      if (replacement) await this.activateMaster(replacement);
    } catch (error) {
      await this.#rollback(moved, 'trash');
      await clearTrashManifest(directory);
      if (error.statusCode) throw error;
      throw failure('Could not move the resume to Trash. The original files were kept.', 500);
    }
    return this.list();
  }

  async #rollback(moved, operation) {
    let incomplete = false;
    for (const { origin, stored } of moved.reverse()) {
      try {
        if (operation === 'trash') await moveFile(stored, origin);
        else await moveFile(origin, stored);
      } catch {
        incomplete = true;
      }
    }
    if (incomplete) throw failure('The operation was interrupted. Some files remain in Trash for recovery.', 500);
  }

  async restore(id) {
    const record = await this.#trashManifest(await this.#trashRoot(), id);
    if (!record) throw failure('The trashed resume was not found.', 404);
    await this.#verifyRestoreRoots(record);
    const moves = [];
    const duplicates = [];
    for (const [index, { origin }] of record.assets.entries()) {
      const stored = path.join(record.directory, `file-${index}`);
      if (!(await safeStat(path.dirname(origin), true))) {
        throw failure('The original resume folder is unavailable. The files are still in Trash.', 409);
      }
      const storedStat = await safeStat(stored);
      const originalStat = await lstat(origin);
      if (!storedStat) {
        // A previously interrupted rollback may already have restored this one.
        if (originalStat?.isFile()) continue;
        throw failure('A file in this Trash item is unavailable.', 409);
      }
      if (sameFile(storedStat, originalStat)) {
        // Interrupted hard-link moves can leave both names for the same file.
        duplicates.push({ origin, stored });
        continue;
      }
      if (originalStat) throw failure('A file already exists in the original location. Restore would overwrite it.', 409);
      moves.push({ origin, stored });
    }
    const moved = [];
    try {
      for (const { origin, stored } of moves) {
        await moveFile(stored, origin);
        moved.push({ origin, stored });
      }
    } catch (error) {
      await this.#rollback(moved, 'restore');
      if (error.statusCode) throw error;
      if (error.code === 'EEXIST') throw failure('A file already exists in the original location. Restore would overwrite it.', 409);
      throw failure('Could not restore the resume. The files are still in Trash.', 500);
    }
    for (const { origin, stored } of duplicates) {
      if (!sameFile(await safeStat(origin), await safeStat(stored))) {
        throw failure('A local resume file changed while restoring it. The Trash entry was kept.', 409);
      }
      await fs.unlink(stored);
    }
    await clearTrashManifest(record.directory);
    return this.list();
  }
}

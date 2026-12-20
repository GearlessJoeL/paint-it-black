import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSafeTailoredDir } from './slug.mjs';

const WORKSPACE_NAMESPACE = '_workspaces';
const OWNER_RECORD = '.workspace-owner.json';

export function resumeItemId(kind, workspace, key) {
  return createHash('sha256').update(JSON.stringify([kind, workspace, key])).digest('hex');
}

// Source IDs use the relative stem, even if two imports both contain resume.tex.
export function resumeMasterId(workspace, filename) {
  return typeof filename === 'string' && /^[^/\\]+\.tex$/.test(filename)
    ? resumeItemId('source', workspace, filename.slice(0, -4)) : null;
}

export async function localPathStat(filename) {
  try {
    return await fs.lstat(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function canonicalDirectory(directory) {
  if (typeof directory !== 'string' || !directory.trim()) return null;
  const resolved = await fs.realpath(directory).catch(() => null);
  return resolved && (await localPathStat(resolved))?.isDirectory() ? resolved : null;
}

export async function discoverResumeWorkspaces(config) {
  const approvedRoots = Array.isArray(config.resumeLibraryRoots) ? config.resumeLibraryRoots : [];
  const explicit = [config.resumeRepoDir, ...approvedRoots];
  const roots = new Set((await Promise.all(explicit.map(canonicalDirectory))).filter(Boolean));
  const dataDir = await canonicalDirectory(config.dataDir);
  const archiveRoots = new Set([
    dataDir ? path.join(dataDir, 'resume') : null,
    await canonicalDirectory(config.resumeArchiveRoot),
  ].filter(Boolean));
  if (!archiveRoots.size) return [...roots];

  const hasResume = async (root) => (await localPathStat(path.join(root, 'resume.tex')))?.isFile() ||
    (await localPathStat(path.join(root, 'tailored')))?.isDirectory();
  for (const importsRoot of archiveRoots) {
    if (!(await localPathStat(importsRoot))?.isDirectory()) continue;
    roots.add(importsRoot);
    const entries = await fs.readdir(importsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const root = path.join(importsRoot, entry.name);
      const legacy = /^resume-[a-z0-9][a-z0-9-]*$/i.test(entry.name);
      const imported = /^[a-z0-9][a-z0-9-]*-\d{4}-\d{2}-\d{2}-[a-f0-9]{4}$/.test(entry.name) &&
        (await localPathStat(path.join(root, 'resume-import.json')))?.isFile();
      if (!legacy && !imported) continue;
      if (await hasResume(root)) roots.add(root);
    }
  }
  return [...roots];
}

// Reject links at each directory component under the application's own root.
// Missing components are safe to create during an authorized write.
async function verifyDirectoryChain(root, parts) {
  let directory = root;
  for (const part of ['', ...parts]) {
    directory = path.join(directory, part);
    const stat = await localPathStat(directory);
    if (stat && !stat.isDirectory()) throw new Error('Resume archive path is not a local directory.');
  }
  return directory;
}

export async function resolveLocalDraftDirectory(workspace, folderSlug) {
  const configured = await canonicalDirectory(workspace) || path.resolve(workspace);
  resolveSafeTailoredDir(configured, folderSlug);
  return verifyDirectoryChain(configured, ['tailored', folderSlug]);
}

export function archivePdfFilename(value, fallback) {
  return typeof value === 'string' && /^[^/\\:\x00-\x1f\x7f"]+\.pdf$/i.test(value) ? value : fallback;
}

async function localJson(filename) {
  const stat = await localPathStat(filename);
  if (!stat?.isFile()) return null;
  try {
    const json = JSON.parse(await fs.readFile(filename, 'utf8'));
    return json && typeof json === 'object' && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

async function snapshotFingerprint(texPath, pdfPath) {
  const stats = await Promise.all([localPathStat(texPath), localPathStat(pdfPath)]);
  if (!stats.every((stat) => stat?.isFile())) return null;
  const [tex, pdf] = await Promise.all([fs.readFile(texPath), fs.readFile(pdfPath)]);
  return createHash('sha256').update(String(tex.length)).update(':').update(tex).update(pdf).digest('hex');
}

async function legacySnapshotFingerprint(directory, version) {
  if (!await localJson(path.join(directory, `v${version}.json`))) return null;
  return snapshotFingerprint(path.join(directory, `v${version}.tex`), path.join(directory, `v${version}.pdf`));
}

async function identifyLegacyOwner(legacyDir, folderSlug, workspaces) {
  const drafts = await Promise.all(workspaces.map(async (workspace) => {
    const directory = await resolveLocalDraftDirectory(workspace, folderSlug).catch(() => null);
    return directory && (await localPathStat(path.join(directory, 'resume.tex')))?.isFile() ? { workspace, directory } : null;
  }));
  const candidates = drafts.filter(Boolean);
  if (candidates.length !== 1) return { ambiguous: candidates.length > 1 };

  const [{ workspace, directory }] = candidates;
  const metadata = await localJson(path.join(directory, 'metadata.json'));
  const pdfFilename = archivePdfFilename(metadata?.pdfFilename, 'resume.pdf');
  const texPath = path.join(directory, 'resume.tex');
  const currentFingerprint = await snapshotFingerprint(texPath, path.join(directory, pdfFilename)) ||
    (pdfFilename === 'resume.pdf' ? null : await snapshotFingerprint(texPath, path.join(directory, 'resume.pdf')));
  if (!currentFingerprint) return {};

  const activeVersion = metadata?.activeVersion;
  const versions = Number.isSafeInteger(activeVersion) && activeVersion > 0 ? [activeVersion] :
    (await fs.readdir(legacyDir)).flatMap((name) => {
      const version = name.match(/^v([1-9]\d*)\.json$/)?.[1];
      return version && Number.isSafeInteger(Number(version)) ? [Number(version)] : [];
    });
  for (const version of versions) {
    if (currentFingerprint === await legacySnapshotFingerprint(legacyDir, version)) {
      return { owner: { workspaceId: resumeItemId('workspace', workspace, ''), version, fingerprint: currentFingerprint } };
    }
  }
  return {};
}

async function inspectRevisionDirectories(config, folderSlug, workspaces) {
  const workspace = await canonicalDirectory(config.resumeRepoDir) || path.resolve(config.resumeRepoDir);
  resolveSafeTailoredDir(workspace, folderSlug);
  const workspaceId = resumeItemId('workspace', workspace, '');
  const revisionsRoot = path.resolve(config.revisionsDir);
  const scopedDir = await verifyDirectoryChain(revisionsRoot, [WORKSPACE_NAMESPACE, workspaceId, folderSlug]);
  const legacyDir = path.join(revisionsRoot, folderSlug);
  const result = { scopedDir, legacyDir, workspaceId, legacyOwned: false };
  if (!(await localPathStat(legacyDir))?.isDirectory()) return result;

  const recordPath = path.join(legacyDir, OWNER_RECORD);
  if (await localPathStat(recordPath)) {
    const record = await localJson(recordPath);
    if (record?.workspaceId !== workspaceId || !Number.isSafeInteger(record.version) ||
        record.version < 1 || typeof record.fingerprint !== 'string') return result;
    const draft = await resolveLocalDraftDirectory(workspace, folderSlug).catch(() => null);
    result.legacyOwned = Boolean(draft && ((await localPathStat(path.join(draft, 'resume.tex')))?.isFile() ||
      (await localPathStat(path.join(draft, 'resume.pdf')))?.isFile()) &&
      record.fingerprint === await legacySnapshotFingerprint(legacyDir, record.version));
    return result;
  }

  const candidates = workspaces
    ? await discoverResumeWorkspaces({ ...config, resumeLibraryRoots: workspaces })
    : await discoverResumeWorkspaces(config);
  const { owner, ambiguous } = await identifyLegacyOwner(legacyDir, folderSlug, candidates);
  return { ...result, owner, ambiguous, recordPath, legacyOwned: owner?.workspaceId === workspaceId };
}

export async function revisionDirectories(config, folderSlug, { workspaces } = {}) {
  const { scopedDir, legacyDir, legacyOwned } = await inspectRevisionDirectories(config, folderSlug, workspaces);
  return { scopedDir, legacyDir, legacyOwned };
}

export async function preserveLegacyOwnership(config, folderSlug, { workspaces, freezeAmbiguous = false } = {}) {
  const observed = await inspectRevisionDirectories(config, folderSlug, workspaces);
  const { scopedDir, legacyDir, legacyOwned, owner, ambiguous, recordPath } = observed;
  if (recordPath && (owner || (ambiguous && freezeAmbiguous))) {
    try {
      await fs.writeFile(recordPath, JSON.stringify(owner || { workspaceId: null }) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return revisionDirectories(config, folderSlug, { workspaces });
    }
  }
  return { scopedDir, legacyDir, legacyOwned };
}

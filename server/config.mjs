import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const KNOWN_INTEGRATION_AGENTS = new Set(['codex', 'claude', 'antigravity', 'api']);
const INFERENCE_POLICIES = new Set(['local-only', 'cli-only', 'any']);
const APPROVAL_MODES = new Set(['review_required', 'auto']);

export const DEFAULT_INTEGRATION_CONFIG = Object.freeze({
  enabled: false,
  inferencePolicy: 'local-only',
  allowedAgentIds: Object.freeze([...KNOWN_INTEGRATION_AGENTS]),
  defaultAgentId: '',
  defaultModel: '',
  defaultEffort: '',
  defaultPageTarget: 1,
  maxPageTarget: 2,
  defaultApprovalMode: 'review_required',
  allowUnattendedAuto: false,
  allowContactRead: false,
  maxQueueDepth: 10,
  syncWaitTimeoutMs: 180_000,
});

function parseEnvBoolean(value) {
  if (typeof value !== 'string') return undefined;
  const lowered = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lowered)) return true;
  if (['0', 'false', 'no', 'off'].includes(lowered)) return false;
  return undefined;
}

function clampInteger(value, min, max, fallback) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= min && num <= max ? num : fallback;
}

export function normalizeIntegrationConfig(raw = {}, env = process.env) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabledEnv = parseEnvBoolean(env.PIB_INTEGRATION_ENABLED);
  const enabled = enabledEnv ?? (source.enabled === true);
  const rawPolicy = String(env.PIB_INTEGRATION_INFERENCE_POLICY || source.inferencePolicy || '').trim();
  const inferencePolicy = INFERENCE_POLICIES.has(rawPolicy) ? rawPolicy : DEFAULT_INTEGRATION_CONFIG.inferencePolicy;
  const envAgents = typeof env.PIB_INTEGRATION_ALLOWED_AGENTS === 'string' && env.PIB_INTEGRATION_ALLOWED_AGENTS.trim()
    ? env.PIB_INTEGRATION_ALLOWED_AGENTS.split(',').map((item) => item.trim()).filter(Boolean)
    : null;
  const rawAgents = envAgents || (Array.isArray(source.allowedAgentIds) ? source.allowedAgentIds : DEFAULT_INTEGRATION_CONFIG.allowedAgentIds);
  const allowedAgentIds = [...new Set(rawAgents.filter((id) => typeof id === 'string' && KNOWN_INTEGRATION_AGENTS.has(id)))];
  const defaultAgentIdRaw = String(env.PIB_INTEGRATION_AGENT ?? source.defaultAgentId ?? '').trim();
  const defaultAgentId = KNOWN_INTEGRATION_AGENTS.has(defaultAgentIdRaw) ? defaultAgentIdRaw : '';
  const defaultModel = String(env.PIB_INTEGRATION_MODEL ?? source.defaultModel ?? '').trim().slice(0, 120);
  const defaultEffort = String(env.PIB_INTEGRATION_EFFORT ?? source.defaultEffort ?? '').trim().slice(0, 40);
  const maxPageTarget = clampInteger(env.PIB_INTEGRATION_MAX_PAGE_TARGET ?? source.maxPageTarget, 1, 2, DEFAULT_INTEGRATION_CONFIG.maxPageTarget);
  const defaultPageTarget = clampInteger(env.PIB_INTEGRATION_PAGE_TARGET ?? source.defaultPageTarget, 1, maxPageTarget, DEFAULT_INTEGRATION_CONFIG.defaultPageTarget);
  const allowAutoEnv = parseEnvBoolean(env.PIB_INTEGRATION_ALLOW_AUTO);
  const allowUnattendedAuto = allowAutoEnv ?? (source.allowUnattendedAuto === true);
  const rawMode = String(env.PIB_INTEGRATION_APPROVAL_MODE ?? source.defaultApprovalMode ?? DEFAULT_INTEGRATION_CONFIG.defaultApprovalMode).trim();
  const defaultApprovalMode = APPROVAL_MODES.has(rawMode) && (rawMode !== 'auto' || allowUnattendedAuto)
    ? rawMode : 'review_required';
  const allowContactEnv = parseEnvBoolean(env.PIB_INTEGRATION_ALLOW_CONTACT);
  const allowContactRead = allowContactEnv ?? (source.allowContactRead === true);
  const maxQueueDepth = clampInteger(env.PIB_INTEGRATION_MAX_QUEUE ?? source.maxQueueDepth, 1, 50, DEFAULT_INTEGRATION_CONFIG.maxQueueDepth);
  const syncWaitTimeoutMs = clampInteger(env.PIB_INTEGRATION_SYNC_TIMEOUT_MS ?? source.syncWaitTimeoutMs, 1000, 600_000, DEFAULT_INTEGRATION_CONFIG.syncWaitTimeoutMs);

  return {
    enabled,
    inferencePolicy,
    allowedAgentIds,
    defaultAgentId,
    defaultModel,
    defaultEffort,
    defaultPageTarget,
    maxPageTarget,
    defaultApprovalMode,
    allowUnattendedAuto,
    allowContactRead,
    maxQueueDepth,
    syncWaitTimeoutMs,
  };
}

export function loadIntegrationConfig(config, env = process.env) {
  let fileIntegration = {};
  if (config?.setupConfigPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(config.setupConfigPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
          parsed.integration && typeof parsed.integration === 'object' && !Array.isArray(parsed.integration)) {
        fileIntegration = parsed.integration;
      }
    } catch { /* No saved setup config or unreadable. */ }
  }
  const merged = { ...(config?.integrationOverrides || {}), ...fileIntegration };
  return normalizeIntegrationConfig(merged, env);
}

export function saveIntegrationConfig(config, patch = {}) {
  if (!config?.setupConfigPath) throw new Error('Companion setupConfigPath is required.');
  const directory = path.dirname(config.setupConfigPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let existing = {};
  try {
    existing = JSON.parse(fs.readFileSync(config.setupConfigPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error('Cannot read the setup configuration. Existing settings were preserved.', { cause: error });
    }
  }
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error('The setup configuration must be a JSON object. Existing settings were preserved.');
  }
  const current = existing.integration && typeof existing.integration === 'object' && !Array.isArray(existing.integration)
    ? existing.integration : {};
  const nextIntegration = normalizeIntegrationConfig({ ...current, ...patch }, {});
  const next = { ...existing, integration: nextIntegration };
  const temporary = path.join(directory, `.config-${randomBytes(10).toString('hex')}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, config.setupConfigPath); }
  finally { fs.rmSync(temporary, { force: true }); }
  return nextIntegration;
}

function findFirstExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

function whichBinary(name) {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(cmd, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)[0]
      ?.trim();
    return out || null;
  } catch {
    return null;
  }
}

function hasAnyTexBinary(dir) {
  return (
    fs.existsSync(path.join(dir, 'pdflatex')) ||
    fs.existsSync(path.join(dir, 'latexmk')) ||
    fs.existsSync(path.join(dir, 'pdflatex.exe'))
  );
}

function discoverTexliveBinDirs() {
  const dirs = [];
  const home = os.homedir();

  // macOS MacTeX / BasicTeX symlink & Homebrew / Intel local bins
  for (const fixedDir of ['/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin']) {
    if (fs.existsSync(fixedDir) && hasAnyTexBinary(fixedDir)) {
      dirs.push(fixedDir);
    }
  }

  // Standard TeX Live trees (~/texlive/<year>/bin/<arch> and /usr/local/texlive/<year>/bin/<arch>)
  for (const texliveRoot of [path.join(home, 'texlive'), '/usr/local/texlive']) {
    try {
      const years = fs.readdirSync(texliveRoot).sort().reverse();
      for (const year of years) {
        if (!/^\d{4}$/.test(year)) continue;
        const binParent = path.join(texliveRoot, year, 'bin');
        if (!fs.existsSync(binParent)) continue;
        for (const arch of fs.readdirSync(binParent)) {
          const candidate = path.join(binParent, arch);
          if (hasAnyTexBinary(candidate)) {
            dirs.push(candidate);
          }
        }
      }
    } catch {
      // ignore if tree does not exist
    }
  }
  return [...new Set(dirs)];
}

export function loadConfig(overrides = {}) {
  const home = os.homedir();
  const defaultDataDir = path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'paint-it-black');
  const dataDir = path.resolve(overrides.dataDir || process.env.PAINT_IT_BLACK_DATA_DIR || defaultDataDir);
  const setupConfigPath = path.join(dataDir, 'config.json');
  let setup = {};
  try { const saved = JSON.parse(fs.readFileSync(setupConfigPath, 'utf8')); if (saved && typeof saved === 'object' && !Array.isArray(saved)) setup = saved; } catch { /* First launch has no saved setup. */ }
  const explicitResume = overrides.resumeRepoDir || process.env.RESUME_REPO_DIR;
  const resumeExplicitRoot = explicitResume ? path.resolve(explicitResume) : null;
  const savedResume = typeof setup.resumeRepoDir === 'string' && setup.resumeRepoDir.trim()
    ? setup.resumeRepoDir : null;
  const legacyResume = dataDir === path.resolve(defaultDataDir) ? path.join(home, 'code', 'resume') : null;
  const hasResume = (dir) => { try { return Boolean(dir && listMasterResumes(dir).length); } catch { return false; } };
  // Keep a saved choice even if its file disappears; setup must request a new
  // selection instead of silently switching to a different legacy resume.
  const librarySelection = resumeExplicitRoot && setup.resumeLibraryForRoot === resumeExplicitRoot ? savedResume : null;
  const selectedResume = librarySelection || explicitResume || savedResume ||
    (hasResume(legacyResume) ? legacyResume : null);
  const host = overrides.host || process.env.HOST || '127.0.0.1';
  const port = Number(overrides.port || process.env.PORT || 8787);
  const resumeRepoDir = path.resolve(selectedResume || path.join(dataDir, 'resume'));
  const resumeMasterFilename = savedResume && path.resolve(savedResume) === resumeRepoDir &&
    typeof setup.resumeMasterFilename === 'string' && path.basename(setup.resumeMasterFilename) === setup.resumeMasterFilename
    ? setup.resumeMasterFilename : null;
  const resumeArchiveRoot = typeof setup.resumeArchiveRoot === 'string' && setup.resumeArchiveRoot.trim() &&
    path.isAbsolute(setup.resumeArchiveRoot) ? path.resolve(setup.resumeArchiveRoot) : null;
  const resumeLibraryRoots = Array.isArray(setup.resumeLibraryRoots)
    ? setup.resumeLibraryRoots.filter((entry) => typeof entry === 'string' && path.isAbsolute(entry)) : [];
  const resumeConfigured = hasResume(selectedResume) && (!resumeMasterFilename ||
    listMasterResumes(resumeRepoDir).some(({ filename }) => filename === resumeMasterFilename));
  const revisionsDir = path.resolve(
    overrides.revisionsDir ||
      process.env.REVISIONS_DIR ||
      (dataDir === path.resolve(defaultDataDir)
        ? path.join(home, '.local', 'state', 'resume-tailor', 'revisions')
        : path.join(dataDir, 'revisions')),
  );

  const managedTexRoot = path.join(dataDir, 'runtime', 'tex', 'bin');
  let managedTexDirs = [];
  try { managedTexDirs = fs.readdirSync(managedTexRoot).map((arch) => path.join(managedTexRoot, arch)).filter(hasAnyTexBinary); } catch { /* Runtime not installed yet. */ }
  const texliveDirs = [...new Set([setup.texBin, ...managedTexDirs, ...discoverTexliveBinDirs()].filter((dir) => typeof dir === 'string' && dir && hasAnyTexBinary(dir)))];
  const exeExt = process.platform === 'win32' ? '.exe' : '';
  const defaultAgyPath = path.join(home, '.gemini', 'bin', `agy${exeExt}`);
  const agyBin =
    findFirstExecutable([
      overrides.agyBin,
      process.env.AGY_BIN,
      defaultAgyPath,
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      whichBinary('agy'),
    ]) || defaultAgyPath;

  const defaultClaudePath = path.join(home, '.local', 'bin', `claude${exeExt}`);
  const claudeBin =
    findFirstExecutable([
      overrides.claudeBin,
      process.env.CLAUDE_BIN,
      defaultClaudePath,
      path.join(home, '.claude', 'local', `claude${exeExt}`),
      path.join(home, '.npm-global', 'bin', `claude${exeExt}`),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      whichBinary('claude'),
    ]) || defaultClaudePath;

  const defaultCodexPath = path.join(home, '.local', 'bin', `codex${exeExt}`);
  const codexBin =
    findFirstExecutable([
      overrides.codexBin,
      process.env.CODEX_BIN,
      defaultCodexPath,
      path.join(home, '.npm-global', 'bin', `codex${exeExt}`),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      whichBinary('codex'),
    ]) || defaultCodexPath;

  const extraPathDirs = [
    path.dirname(agyBin),
    path.dirname(claudeBin),
    path.dirname(codexBin),
    ...texliveDirs,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Library/TeX/texbin',
    path.join(home, '.local', 'bin'),
  ].filter(Boolean);

  return {
    host,
    port,
    dataDir,
    setupConfigPath,
    resumeConfigured,
    resumeSource: resumeConfigured ? 'user' : null,
    resumeRepoDir,
    resumeArchiveRoot,
    resumeMasterFilename,
    previousMasterId: savedResume && path.resolve(savedResume) === resumeRepoDir ? setup.previousMasterId : null,
    resumeExplicitRoot,
    resumeLibraryRoots,
    revisionsDir,
    agyBin,
    claudeBin,
    codexBin,
    apiDefaults: {
      provider: overrides.apiProvider || process.env.API_PROVIDER || 'openai',
      baseUrl: overrides.apiBaseUrl || process.env.API_BASE_URL || '',
    },
    texliveDirs,
    extraPathDirs,
    maxRepairAttempts: Number(overrides.maxRepairAttempts ?? process.env.MAX_REPAIR_ATTEMPTS ?? 2),
    integrationOverrides: overrides.integration && typeof overrides.integration === 'object' ? overrides.integration : null,
  };
}

export function buildToolEnv(config) {
  const existingPath = process.env.PATH || process.env.Path || '';
  const merged = [...new Set([...config.extraPathDirs, ...existingPath.split(path.delimiter)])].filter(Boolean);
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
  };
}

export function listMasterResumes(resumeRepoDir) {
  if (!fs.existsSync(resumeRepoDir)) return [];
  const entries = fs.readdirSync(resumeRepoDir, { withFileTypes: true });
  const texFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tex'))
    .map((entry) => entry.name)
    .sort((a, b) => {
      if (a === 'resume.tex') return -1;
      if (b === 'resume.tex') return 1;
      return a.localeCompare(b);
    });

  return texFiles.map((filename) => {
    let label = filename;
    let description = 'Custom LaTeX master';
    if (filename === 'resume.tex') {
      label = 'Primary resume (resume.tex)';
      description = 'Your editable resume master';
    } else if (filename === 'resume-parttime.tex') {
      label = 'Part-time / Service (resume-parttime.tex)';
      description = 'Part-time, retail, food service, and hospitality master';
    }
    return {
      filename,
      path: path.join(resumeRepoDir, filename),
      label,
      description,
    };
  });
}

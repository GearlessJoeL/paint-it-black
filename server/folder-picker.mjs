import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PICKER_TIMEOUT_MS = 120_000;

async function resolveExistingDir(initialDir) {
  if (typeof initialDir !== 'string' || !initialDir.trim() || initialDir.includes('\0')) return '';
  let candidate = initialDir.trim();
  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(os.homedir(), candidate.slice(1));
  }
  if (!path.isAbsolute(candidate)) return '';
  try {
    const stat = await fs.stat(candidate);
    return stat.isDirectory() ? candidate : '';
  } catch {
    return '';
  }
}

function stripTrailingSeparators(value) {
  if (value === '/' || /^[A-Za-z]:\\$/.test(value)) return value;
  return value.replace(/[\\/]+$/, '') || '/';
}

async function pickDarwinFolder(initialDir, runExec, env) {
  const script = [
    'on run argv',
    '  set promptText to "Choose Resume Archive Folder"',
    '  if (count of argv) > 0 and item 1 of argv is not "" then',
    '    set startAlias to POSIX file (item 1 of argv)',
    '    return POSIX path of (choose folder with prompt promptText default location startAlias)',
    '  else',
    '    return POSIX path of (choose folder with prompt promptText)',
    '  end if',
    'end run',
  ].join('\n');
  const args = ['-e', script];
  if (initialDir) args.push('--', initialDir);
  try {
    const { stdout } = await runExec('osascript', args, { timeout: PICKER_TIMEOUT_MS, env });
    const picked = String(stdout || '').trim();
    return picked ? { cancelled: false, path: stripTrailingSeparators(picked) } : { cancelled: true, path: null };
  } catch (error) {
    const text = `${error?.stderr || ''}\n${error?.message || ''}`;
    if (/user canceled|-128/i.test(text)) {
      return { cancelled: true, path: null };
    }
    throw new Error(error?.stderr?.trim() || error?.message || 'Could not open the macOS folder picker.');
  }
}

async function execPowershellPicker(runExec, args, env, { wsl = false } = {}) {
  const candidates = wsl
    ? ['powershell.exe', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe']
    : ['powershell.exe'];
  let lastErr;
  for (const bin of candidates) {
    try {
      return await runExec(bin, args, { timeout: PICKER_TIMEOUT_MS, env });
    } catch (error) {
      lastErr = error;
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  throw lastErr;
}

async function pickWindowsFolder(initialDir, runExec, env, { wsl = false } = {}) {
  let winInitial = initialDir;
  if (wsl && initialDir) {
    try {
      const { stdout } = await runExec('wslpath', ['-w', initialDir], { timeout: 5000, env });
      winInitial = String(stdout || '').trim();
    } catch {
      winInitial = '';
    }
  }

  const psScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dialog.Description = 'Choose Resume Archive Folder'",
    '$dialog.UseDescriptionForTitle = $true',
    '$dialog.ShowNewFolderButton = $true',
    'if ($env:PIB_PICKER_INITIAL_DIR -and (Test-Path -LiteralPath $env:PIB_PICKER_INITIAL_DIR)) {',
    '  $dialog.SelectedPath = $env:PIB_PICKER_INITIAL_DIR',
    '}',
    '$result = $dialog.ShowDialog($owner)',
    '$owner.Dispose()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {',
    '  [Console]::Out.Write($dialog.SelectedPath)',
    '}',
  ].join('; ');

  const { stdout } = await execPowershellPicker(
    runExec,
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
    { ...env, PIB_PICKER_INITIAL_DIR: winInitial || '' },
    { wsl },
  );
  const picked = String(stdout || '').trim();
  if (!picked) return { cancelled: true, path: null };

  if (wsl) {
    const { stdout: unixOut } = await runExec('wslpath', ['-u', picked], { timeout: 5000, env });
    const linuxPath = String(unixOut || '').trim();
    if (!linuxPath) throw new Error('Could not convert the selected Windows folder to a WSL path.');
    return { cancelled: false, path: stripTrailingSeparators(linuxPath) };
  }
  return { cancelled: false, path: stripTrailingSeparators(picked) };
}

async function pickLinuxDesktopFolder(initialDir, runExec, env) {
  const zenityArgs = ['--file-selection', '--directory', '--title=Choose Resume Archive Folder'];
  if (initialDir) zenityArgs.push(`--filename=${initialDir.endsWith('/') ? initialDir : `${initialDir}/`}`);

  try {
    const { stdout } = await runExec('zenity', zenityArgs, { timeout: PICKER_TIMEOUT_MS, env });
    const picked = String(stdout || '').trim();
    return picked ? { cancelled: false, path: stripTrailingSeparators(picked) } : { cancelled: true, path: null };
  } catch (error) {
    if (error?.code === 1 && !String(error?.stderr || '').trim()) {
      return { cancelled: true, path: null };
    }
    if (error?.code !== 'ENOENT') {
      throw new Error(error?.stderr?.trim() || error?.message || 'Could not open the folder picker.');
    }
  }

  try {
    const { stdout } = await runExec(
      'kdialog',
      ['--getexistingdirectory', initialDir || os.homedir(), '--title', 'Choose Resume Archive Folder'],
      { timeout: PICKER_TIMEOUT_MS, env },
    );
    const picked = String(stdout || '').trim();
    return picked ? { cancelled: false, path: stripTrailingSeparators(picked) } : { cancelled: true, path: null };
  } catch (error) {
    if (error?.code === 1 && !String(error?.stderr || '').trim()) {
      return { cancelled: true, path: null };
    }
    if (error?.code === 'ENOENT') {
      const unavailable = new Error('No GUI folder picker is available on this system. Type the folder path instead.');
      unavailable.statusCode = 501;
      throw unavailable;
    }
    throw new Error(error?.stderr?.trim() || error?.message || 'Could not open the folder picker.');
  }
}

export async function pickArchiveFolder({
  initialDir = '',
  platform = process.platform,
  env = process.env,
  runExec = execFileAsync,
  isWsl,
} = {}) {
  const resolvedInitial = await resolveExistingDir(initialDir);
  const runningWsl =
    isWsl ??
    (platform === 'linux' &&
      (Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) || fsSync.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')));

  if (platform === 'darwin') {
    return pickDarwinFolder(resolvedInitial, runExec, env);
  }
  if (platform === 'win32' || runningWsl) {
    return pickWindowsFolder(resolvedInitial, runExec, env, { wsl: runningWsl });
  }
  if (platform === 'linux') {
    return pickLinuxDesktopFolder(resolvedInitial, runExec, env);
  }

  const unsupported = new Error('No GUI folder picker is available on this platform. Type the folder path instead.');
  unsupported.statusCode = 501;
  throw unsupported;
}

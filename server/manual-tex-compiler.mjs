import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { parseLatexLog, pdfLatexInput } from './latex.mjs';
import { hasBalancedLatexBraces } from './latex-slots.mjs';
import { stripLatexComments } from './latex-comments.mjs';

const execFileAsync = promisify(execFile);
const MAX_SOURCE = 512 * 1024;
const MAX_PDF = 8 * 1024 * 1024;
const MAX_LOG = 256 * 1024;
const MAX_SCRATCH = 64 * 1024 * 1024;
const MAX_RSS_KIB = 512 * 1024;
const JOB_MS = 20_000;
const PROBE_MS = 8000;
const STATUS_MS = 60_000;
const SOURCE = 'resume.tex';
const OUTPUTS = ['resume.pdf', 'resume.log', 'resume.aux', 'resume.out', 'resume.toc', 'resume.lof', 'resume.lot'];
const EXEC_LIMITS = 'ulimit -t 16 && ulimit -f 16384 && ulimit -n 64 && ulimit -c 0 && exec "$@"';
const COMMON_ARGS = ['-no-shell-escape', '-no-mktex=tex', '-no-mktex=tfm', '-interaction=nonstopmode', '-halt-on-error', '-file-line-error'];
const TEX_ARGS = ['-progname=pdflatex', '-fmt=pdflatex', '-no-mktex=pk', ...COMMON_ARGS, ...pdfLatexInput(SOURCE)];
const XE_ARGS = ['-progname=xelatex', '-fmt=xelatex', '-no-parse-first-line', '-no-pdf', ...COMMON_ARGS, SOURCE];
const RERUN = '^(LaTeX Warning: .*|\\(rerunfilecheck\\) +)Rerun to get (cross-references|outlines|annotations) right';
const RERUN_WARNING = new RegExp(RERUN, 'im');
const SAMPLE = '\\documentclass{article}\n\\begin{document}\nNative compiler preflight.\n\\end{document}\n';
const CHECK_PROFILE = [
  'IFS= read -r line < "$1" && [ "$line" = "fixture source" ] || exit 21',
  'printf "%s\\n" "fixture output" > "$2" || exit 22',
  'if IFS= read -r outside < "$3"; then exit 23; fi',
  'if printf "%s\\n" "unexpected write" > "$4"; then exit 24; fi',
  'printf "%s" "sandbox-verified"',
].join('\n');
const LINUX_COMPILE = [
  'code=0',
  '"$@" > /dev/null || code=$?',
  "if [ \"$code\" -eq 0 ] && /bin/grep -Eiq '" + RERUN + "' resume.log; then \"$@\" > /dev/null || code=$?; fi",
  'if [ -f resume.log ]; then /bin/cat resume.log >&2; fi',
  'if [ "$code" -eq 0 ] && [ -f resume.pdf ]; then /bin/cat resume.pdf; fi',
  'exit "$code"',
].join('\n');

const DANGEROUS_CONTROL = /^(?:openin|openout|read|readline|write|immediate|catcode|csname|endcsname|directlua|luaexec|luafunction|latelua|scantokens|pdfprimitive|primitive|every.*|special|let|futurelet|chardef|mathchardef|countdef|toksdef|escapechar|endlinechar|newlinechar|lccode|uccode|ExplSyntaxOn|makeatletter)$/i;
const DIRECT_FILE_COMMAND = /^(?:input|include(?:only|graphics|pdf(?:merge)?)?|openin|openout|IfFileExists|InputIfFileExists|lstinputlisting|verbatiminput|includestandalone|import|subimport|includefrom|subincludefrom|inputfrom|subinputfrom|newread|newwrite|write18|readline|pdfobj|pdfximage|pdfxform|pdfannot|pdfextension|pdfmdfivesum|pdffilesize|pdffilemoddate|pdffiledump|ShellEscape|RestrictedShellEscape|filecontents|faFile.*)$/i;

export function validateManualTexSource(latex) {
  if (typeof latex !== 'string' || Buffer.byteLength(latex) > MAX_SOURCE ||
      !/\\documentclass(?:\[[^\]]*\])?\s*\{/.test(latex) || !/\\begin\s*\{document\}/.test(latex) ||
      !/\\end\s*\{document\}/.test(latex) || !hasBalancedLatexBraces(latex)) {
    return { message: 'Enter a complete LaTeX document with balanced braces, up to 512 KiB.', severity: 'error' };
  }
  const at = (index, message) => ({ line: latex.slice(0, index).split('\n').length, message, severity: 'error' });
  const encoding = /\^\^|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.exec(latex);
  if (encoding) {
    return at(encoding.index, 'This LaTeX source uses unsupported character encoding.');
  }
  // Scan the raw text to avoid relying on the document's handling of comments.
  const source = latex.replace(/\\input\s*\{glyphtounicode\}/g, (match) => match.replace(/[^\r\n]/g, ' '));
  for (const match of source.matchAll(/\\([A-Za-z@]+|.)/gs)) {
    const [, command] = match;
    if (command === 'faFile') continue; // Font Awesome icon, not a file access command.
    if (DANGEROUS_CONTROL.test(command) || DIRECT_FILE_COMMAND.test(command) || command.includes('@')) {
      return at(match.index, '\\' + command.slice(0, 64) + ' is unavailable in the isolated LaTeX renderer.');
    }
  }
  const embedded = /\\begin\s*\{(?:filecontents\*?|VerbatimOut)\}/i.exec(source);
  if (embedded) {
    return at(embedded.index, 'Render a self-contained LaTeX document without embedded file creation.');
  }
  for (const match of source.matchAll(/\\(?:documentclass|usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    const [, packages] = match;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\s*,\s*[A-Za-z0-9][A-Za-z0-9_-]*)*$/.test(packages)) {
      return at(match.index, 'Use installed distribution package names, without local paths.');
    }
  }
  return null;
}

function failure(message) {
  return { ok: false, diagnostics: [{ message, severity: 'error' }] };
}

async function exists(location) {
  return Boolean(await fs.stat(location).catch(() => null));
}

async function executable(location) {
  try {
    await fs.access(location, fs.constants.X_OK);
    const resolved = await fs.realpath(location);
    return (await fs.stat(resolved)).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

async function findTex(config) {
  const search = new Set([...(config.texliveDirs || []), ...(config.extraPathDirs || [])]);
  if (process.platform === 'linux') search.add('/usr/bin');
  for (const bin of search) {
    const compiler = await executable(path.join(bin, 'pdflatex'));
    if (!compiler || !/^(?:pdftex|pdflatex)$/.test(path.basename(compiler))) continue;
    const root = path.resolve(path.dirname(compiler), '..', '..');
    if (root !== '/' && await exists(path.join(root, 'texmf-dist'))) {
      return { compiler, root, readTrees: [root] };
    }
    if (process.platform === 'linux' && path.dirname(compiler) === '/usr/bin' &&
        await exists('/usr/share/texlive/texmf-dist')) {
      const readTrees = ['/usr/share/texlive', '/usr/share/texmf', '/var/lib/texmf', '/etc/texmf'];
      return { compiler, readTrees: (await Promise.all(readTrees.map(async (dir) => await exists(dir) ? dir : null))).filter(Boolean) };
    }
  }
  return null;
}

function cleanEnv(work) {
  return {
    PATH: '/usr/bin:/bin', HOME: work, TMPDIR: work, LANG: 'C', LC_ALL: 'C',
    TEXMFHOME: work, TEXMFVAR: work, TEXMFCONFIG: work, TEXMFOUTPUT: work,
    openout_any: 'p', openin_any: 'p', shell_escape: 'f',
    MKTEXFMT: '0', MKTEXTEX: '0', MKTEXTFM: '0', MKTEXPK: '0',
  };
}

function literal(location) {
  return '(literal ' + JSON.stringify(location) + ')';
}

function subpath(location) {
  return '(subpath ' + JSON.stringify(location) + ')';
}

function readAncestors(paths) {
  const ancestors = new Set(['/']);
  for (const location of paths) {
    for (let current = path.dirname(location); !ancestors.has(current); current = path.dirname(current)) ancestors.add(current);
  }
  return [...ancestors].map(literal);
}

function seatbelt(runtime, work, program, args) {
  const output = OUTPUTS.map((filename) => path.join(work, filename));
  if (path.basename(program) === 'xetex') output.push(path.join(work, 'resume.xdv'));
  const system = ['/System/Library', '/usr/lib', '/System/Volumes/Preboot/Cryptexes/OS', '/System/Cryptexes/OS',
    '/System/Volumes/Preboot/Cryptexes/Incoming/OS', '/System/Volumes/Preboot/Cryptexes/Rosetta'];
  const specials = ['/dev/null', '/dev/random', '/dev/urandom'];
  const readOnly = [program, ...specials];
  const readTrees = [work, ...runtime.readTrees, ...system];
  const profile = [
    '(version 1)', '(deny default)', '(allow sysctl-read)',
    '(allow process-info* (target self))', '(allow signal (target self))',
    // Apple dyld opens this exact vnode as a directory descriptor on newer macOS.
    '(allow file-read* file-test-existence (literal "/"))',
    '(allow process-exec ' + literal(program) + ')',
    '(allow file-read* file-map-executable ' + [...readOnly.map(literal), ...readTrees.map(subpath)].join(' ') + ')',
    '(allow file-read-metadata ' + readAncestors([...readOnly, ...readTrees]).join(' ') + ')',
    '(allow file-write* ' + [...output, '/dev/null'].map(literal).join(' ') + ')',
  ].join('\n');
  return { cwd: work, env: cleanEnv(work), args: [runtime.sandbox, '-p', profile, program, ...args] };
}

function bubblewrap(runtime, work, program, args) {
  const binds = runtime.binds.flatMap(([from, to]) => ['--ro-bind', from, to]);
  return {
    cwd: work, env: cleanEnv(work), pdfOutput: program === runtime.sh && args[1] === LINUX_COMPILE,
    args: [runtime.sandbox, '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-net', '--unshare-uts', '--unshare-ipc',
      '--unshare-cgroup-try', '--die-with-parent', '--cap-drop', 'ALL',
      '--dev', '/dev', ...binds,
      '--size', String(MAX_SCRATCH), '--tmpfs', '/work',
      '--ro-bind', path.join(work, SOURCE), '/work/' + SOURCE,
      '--remount-ro', '/', '--remount-ro', '/dev',
      '--clearenv', ...Object.entries(cleanEnv('/work')).flatMap(([key, value]) => ['--setenv', key, value]),
      '--chdir', '/work', '--', program, ...args],
  };
}

async function localRuntime(config) {
  // Seatbelt is deprecated on macOS. Linux/WSL needs Bubblewrap and usable user namespaces.
  // Neither installation alone establishes support. A synthetic file-access and compile probe must pass.
  const sandboxName = process.platform === 'darwin' ? '/usr/bin/sandbox-exec' :
    process.platform === 'linux' ? '/usr/bin/bwrap' : null;
  if (!sandboxName) return { unavailable: 'Isolated rendering is only available on macOS and Linux/WSL.' };
  const sandbox = await executable(sandboxName);
  if (!sandbox) {
    return { unavailable: process.platform === 'linux' ?
      'Install Bubblewrap to enable isolated rendering on Linux/WSL.' : 'The macOS sandbox tool is unavailable.' };
  }
  const tex = await findTex(config);
  if (!tex) return { unavailable: 'No supported local pdfLaTeX installation was found. Run companion setup.' };
  const sh = await executable(process.platform === 'darwin' ? '/bin/bash' : '/bin/sh');
  const ps = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
  if (!sh) return { unavailable: 'The local process limit launcher is unavailable.' };
  if (process.platform === 'darwin') return { ...tex, sandbox, sh, ps, command: seatbelt };
  const libraries = ['/lib', '/lib64', '/usr/lib', '/usr/lib64', '/etc/ld.so.cache'];
  const mounts = (await Promise.all(libraries.map(async (dir) => await exists(dir) ? dir : null))).filter(Boolean);
  const binds = [...tex.readTrees, ...mounts].map((location) => [location, location]);
  if (!tex.root) binds.push([tex.compiler, tex.compiler]);
  binds.push([sh, '/bin/sh'], [await executable('/bin/cat'), '/bin/cat'], [await executable('/bin/grep'), '/bin/grep']);
  if (binds.some(([source]) => !source)) return { unavailable: 'A required local sandbox runtime tool is unavailable.' };
  return { ...tex, sandbox, sh: '/bin/sh', ps, binds, command: bubblewrap };
}

function stopGroup(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function rssForGroup(ps, pid) {
  const { stdout } = await execFileAsync(ps, ['-axo', 'pgid=,rss='], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 500, maxBuffer: 256 * 1024,
  });
  return stdout.split('\n').reduce((total, line) => {
    const [group, rss] = line.trim().split(/\s+/).map(Number);
    return group === pid && Number.isFinite(rss) ? total + rss : total;
  }, 0);
}

function runSandbox(runtime, details, { signal, deadline }) {
  if (signal?.aborted || Date.now() >= deadline) return Promise.resolve({ stopped: 'Rendering was cancelled or timed out.' });
  return new Promise((resolve) => {
    const { cwd, env, args, pdfOutput } = details;
    const stdoutLimit = pdfOutput ? runtime.maxPdfBytes : MAX_LOG;
    const child = spawn('/bin/sh', ['-c', EXEC_LIMITS, 'manual-tex-limits', ...args], {
      cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let outBytes = 0;
    let errBytes = 0;
    let stopped;
    let monitoring = false;
    let finished = false;
    function stop(reason) {
      if (finished || stopped) return;
      stopped = reason;
      if (child.pid) {
        try { stopGroup(child.pid); } catch { child.kill('SIGKILL'); }
      }
    }
    const abort = () => stop('Rendering was cancelled.');
    const timer = setTimeout(() => stop('Rendering exceeded its time limit.'), Math.max(1, deadline - Date.now()));
    const monitor = setInterval(async () => {
      if (monitoring || finished || stopped || !child.pid) return;
      monitoring = true;
      try {
        if (await rssForGroup(runtime.ps, child.pid) > MAX_RSS_KIB) stop('Rendering exceeded its memory limit.');
      } catch {
        // Resident-size sampling is best effort across the supported hosts.
      } finally {
        monitoring = false;
      }
    }, 180);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > stdoutLimit) stop(pdfOutput ? pdfSizeError(runtime.maxPdfBytes) : 'Compiler diagnostics exceeded the output limit.');
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes > MAX_LOG) stop('Compiler diagnostics exceeded the output limit.');
      else stderr.push(chunk);
    });
    child.on('error', () => stop('The isolated compiler could not be started.'));
    child.on('close', (exitCode, exitSignal) => {
      finished = true;
      clearTimeout(timer);
      clearInterval(monitor);
      signal?.removeEventListener('abort', abort);
      if (child.pid) {
        try { stopGroup(child.pid); } catch { /* The process group already exited. */ }
      }
      resolve({ stopped, exitCode, exitSignal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
}

async function scratch(parent, action) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(parent, 'paint-manual-tex-')));
  try {
    return await action(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function boundedFile(filename, max) {
  const stat = await fs.lstat(filename).catch(() => null);
  if (!stat?.isFile() || stat.size > max) return null;
  return fs.readFile(filename);
}

function sandboxLaunchFailed(result, log) {
  if (result.stopped) return result.stopped === 'The isolated compiler could not be started.';
  // Diagnostics written by an already running compiler cannot invalidate native capability.
  if (log?.subarray(0, 14).toString() === 'This is pdfTeX') return false;
  return /^(?:sandbox-exec|bwrap):/m.test(result.stderr?.toString() || '') ||
    (result.exitSignal === 'SIGABRT' && !log?.length);
}

function pdfSizeError(limit) {
  return 'The rendered PDF exceeds the ' + (limit === MAX_PDF ? '8 MiB' : limit + '-byte') + ' limit.';
}

function pdfPageCount(pdf, signal, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0 || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./manual-tex-pdf-worker.mjs', import.meta.url), {
      workerData: pdf, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    let settled = false;
    const finish = (pages = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.terminate().catch(() => {});
      resolve(Number.isSafeInteger(pages) && pages > 0 ? pages : null);
    };
    const abort = () => finish();
    const timer = setTimeout(abort, remaining);
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', finish);
    worker.once('error', abort);
    worker.once('exit', abort);
    if (signal?.aborted) abort();
  });
}

const ERROR_TYPES = [
  [/undefined control sequence/i, 'Unknown LaTeX command.'],
  [/file .+ not found/i, 'A required LaTeX package or file is missing.'],
  [/missing .+ inserted|extra .+ or forgotten|runaway argument/i, 'Check unmatched syntax near this point.'],
  [/emergency stop|fatal error/i, 'The compiler stopped before it could finish.'],
];

function diagnostics(summary, exitCode, log) {
  const items = [];
  const add = (heading, line) => {
    const message = ERROR_TYPES.find(([pattern]) => pattern.test(heading))?.[1] || 'LaTeX compilation error.';
    if (items.length >= 8 || items.some((item) => item.line === line && item.message === message)) return;
    items.push({ ...(line && { line }), message, severity: 'error' });
  };
  if (exitCode !== 0) {
    for (const [, line, heading] of log.matchAll(/^(?:\.\/)?resume\.tex:(\d{1,6}):\s*([^\n]+)/gm)) {
      if (!/\bwarning\b/i.test(heading)) add(heading, Number(line));
    }
  }
  for (const entry of summary.errors) {
    const heading = entry.split(' | ', 1)[0];
    const match = entry.match(/(?:^|[|\n]\s*)l\.(\d{1,6})\b/);
    add(heading, match ? Number(match[1]) : undefined);
  }
  if (exitCode !== 0 && !items.length) items.push({ message: 'LaTeX compilation did not finish.', severity: 'error' });
  if (summary.overfullHbox.length || summary.overfullVbox.length) {
    items.push({ message: 'Some content extends beyond the available space.', severity: 'warning' });
  }
  return items;
}

// XeTeX would normally launch a shell to convert XDV. Run the two fixed
// executables separately under the same file restrictions and deadline.
async function xePrograms(runtime) {
  if (process.platform !== 'darwin') return null;
  const bin = path.dirname(runtime.compiler);
  const programs = ['xetex', 'xdvipdfmx'].map((name) => path.join(bin, name));
  const resolved = await Promise.all(programs.map(executable));
  return programs.every((program, i) => program === resolved[i]) ? programs : null;
}

async function compileInScratch(runtime, latex, { signal, deadline }) {
  const preamble = stripLatexComments(latex).split(/\\begin\s*\{document\}/, 1)[0];
  const useXe = /^\s*%[ \t]*!TEX[ \t]+program[ \t]*=[ \t]*xelatex[ \t]*(?:\r?\n|$)/i.test(latex) ||
    (!/\\if(?:PDFTeX|pdftex|XeTeX|xetex|LuaTeX|luatex)\b/.test(preamble) &&
      /\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{[^}]*\b(?:fontspec|xeCJK)\b/.test(preamble));
  const xe = useXe && await xePrograms(runtime);
  if (useXe && !xe) return failure('This source needs an isolated macOS TeX Live installation with XeLaTeX and xdvipdfmx.');
  return scratch(os.tmpdir(), async (work) => {
    await fs.writeFile(path.join(work, SOURCE), latex, { flag: 'wx', mode: 0o600 });
    const linux = process.platform === 'linux';
    const details = linux ? runtime.command(runtime, work, runtime.sh, ['-c', LINUX_COMPILE, 'manual-tex', runtime.compiler, ...TEX_ARGS]) :
      runtime.command(runtime, work, xe ? xe[0] : runtime.compiler, xe ? XE_ARGS : TEX_ARGS);
    const run = async () => {
      const result = await runSandbox(runtime, details, { signal, deadline });
      const log = linux ? result.stderr : await boundedFile(path.join(work, 'resume.log'), MAX_LOG);
      return { result, log };
    };
    let { result, log } = await run();
    if (!linux && !result.stopped && result.exitCode === 0 && log && RERUN_WARNING.test(log.toString())) {
      ({ result, log } = await run());
    }
    const launchFailure = sandboxLaunchFailed(result, log);
    if (launchFailure) return { ...failure('The verified sandbox could not launch. Restart the companion after checking setup.'), launchFailure };
    if (result.stopped) return failure(result.stopped);
    if (result.exitSignal === 'SIGXFSZ' || result.exitCode === 128 + os.constants.signals.SIGXFSZ) {
      return failure('Compiler output exceeded the per-file size limit.');
    }
    const logText = log?.toString() || result.stderr.toString('utf8') || result.stdout.toString('utf8');
    const summary = parseLatexLog(logText);
    const notices = diagnostics(summary, result.exitCode, logText);
    if (result.exitCode !== 0 || notices.some(({ severity }) => severity === 'error')) return { ok: false, diagnostics: notices };
    if (!log?.length) return failure('The compiler did not return bounded diagnostics.');
    if (xe) {
      const convert = runtime.command(runtime, work, xe[1], ['-q', '-o', 'resume.pdf', 'resume.xdv']);
      const converted = await runSandbox(runtime, convert, { signal, deadline });
      if (converted.stopped || converted.exitCode !== 0) return failure(converted.stopped || 'XeLaTeX could not convert the preview to PDF.');
    }
    const pdfPath = path.join(work, 'resume.pdf');
    if (!linux && (await fs.lstat(pdfPath).catch(() => null))?.size > runtime.maxPdfBytes) {
      return failure(pdfSizeError(runtime.maxPdfBytes));
    }
    const pdf = linux ? result.stdout : await boundedFile(pdfPath, runtime.maxPdfBytes);
    if (!pdf?.length || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') return failure('The compiler did not return a usable PDF.');
    const pageCount = await pdfPageCount(pdf, signal, deadline);
    if (!pageCount) {
      if (signal?.aborted) return failure('Rendering was cancelled.');
      if (Date.now() >= deadline) return failure('Rendering exceeded its time limit.');
      return failure('The rendered PDF page count could not be verified.');
    }
    if (pageCount > 1) notices.push({ message: 'The PDF has ' + pageCount + ' pages.', severity: 'warning' });
    return {
      ok: true, pdf, diagnostics: notices,
      logSummary: {
        pageCount, isOnePage: pageCount === 1, hasSevereOverfull: summary.hasSevereOverfull,
        overfullHbox: summary.overfullHbox.map(({ pt, line }) => ({ pt, line })),
        overfullVbox: summary.overfullVbox.map(({ pt }) => ({ pt })),
        maxOverfullHboxPt: summary.maxOverfullHboxPt,
      },
    };
  });
}

async function verifyProfile(runtime, deadline) {
  return scratch(os.tmpdir(), async (outside) => {
    const canaryRead = path.join(outside, 'outside-read.txt');
    const canaryWrite = path.join(outside, 'outside-write.txt');
    await fs.writeFile(canaryRead, 'fixture secret\n', { mode: 0o600 });
    await fs.writeFile(canaryWrite, 'fixture guard\n', { mode: 0o600 });
    return scratch(os.tmpdir(), async (work) => {
      await fs.writeFile(path.join(work, SOURCE), 'fixture source\n', { mode: 0o600 });
      const inside = process.platform === 'darwin' ? work : '/work';
      const details = runtime.command(runtime, work, runtime.sh, [
        '-c', CHECK_PROFILE, 'manual-tex-preflight', path.join(inside, SOURCE), path.join(inside, 'resume.aux'), canaryRead, canaryWrite,
      ]);
      const result = await runSandbox(runtime, details, { deadline });
      const verified = result.exitCode === 0 && !result.stopped && result.stdout.toString('utf8') === 'sandbox-verified' &&
        await fs.readFile(canaryWrite, 'utf8') === 'fixture guard\n';
      return { verified, launchFailure: sandboxLaunchFailed(result) };
    });
  });
}

function availabilityBefore(check, signal, deadline) {
  return new Promise((resolve) => {
    const done = (result = null) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve(result);
    };
    const cancel = () => done();
    const timer = setTimeout(cancel, Math.max(1, deadline - Date.now()));
    signal?.addEventListener('abort', cancel, { once: true });
    check.then(done, cancel);
    if (signal?.aborted) cancel();
  });
}

export function createManualTexCompiler({ config, maxPdfBytes = MAX_PDF }) {
  let checked;
  let pending;
  let compiling = false;

  async function prepare() {
    const runtime = await localRuntime(config);
    if (runtime.unavailable) return { ready: false, reason: runtime.unavailable };
    runtime.maxPdfBytes = Number.isSafeInteger(maxPdfBytes) && maxPdfBytes > 0 ? Math.min(MAX_PDF, maxPdfBytes) : MAX_PDF;
    const deadline = Date.now() + PROBE_MS;
    const profile = await verifyProfile(runtime, deadline);
    if (profile.launchFailure) {
      return { ready: false, reason: process.platform === 'linux' ?
        'Bubblewrap could not start. Check that this system allows unprivileged user namespaces.' :
        'The macOS file sandbox could not start. Rendering is disabled.' };
    }
    if (!profile.verified) {
      return { ready: false, reason: 'The local renderer could not verify its file sandbox. Rendering is disabled.' };
    }
    const proof = await compileInScratch(runtime, SAMPLE, { deadline });
    if (!proof.ok || !proof.logSummary.isOnePage) {
      return { ready: false, reason: 'pdfLaTeX could not compile inside the verified sandbox. Run companion setup.' };
    }
    return { ready: true, runtime };
  }

  async function ready() {
    if (checked && Date.now() < checked.expires) return checked.result;
    if (!pending) {
      pending = prepare()
        .catch(() => ({ ready: false, reason: 'The isolated local compiler is unavailable.' }))
        .then((result) => {
          checked = { result, expires: result.ready ? Infinity : Date.now() + STATUS_MS };
          return result;
        }).finally(() => { pending = null; });
    }
    return pending;
  }

  return {
    async status() {
      const { ready: available, reason } = await ready();
      return { ready: available, ...(reason && { reason }) };
    },
    async compile({ latex, signal, deadline = Date.now() + JOB_MS }) {
      const validation = validateManualTexSource(latex);
      if (validation) return { ok: false, diagnostics: [validation] };
      if (compiling) return failure('Another manual render is already running.');
      const stopAt = Math.min(Number.isFinite(deadline) ? deadline : Date.now() + JOB_MS, Date.now() + JOB_MS);
      if (signal?.aborted || stopAt <= Date.now()) return failure('Rendering was cancelled or timed out.');
      compiling = true;
      try {
        const availability = await availabilityBefore(ready(), signal, stopAt);
        if (!availability) return failure('Rendering was cancelled or timed out.');
        if (!availability.ready) return failure(availability.reason);
        const { launchFailure, ...result } = await compileInScratch(availability.runtime, latex, { signal, deadline: stopAt });
        if (launchFailure) {
          checked = { result: { ready: false, reason: result.diagnostics[0].message }, expires: Infinity };
        }
        return result;
      } catch {
        return failure('The isolated renderer could not complete the PDF.');
      } finally {
        compiling = false;
      }
    },
  };
}

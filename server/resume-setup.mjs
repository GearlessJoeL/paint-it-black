import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildToolEnv, listMasterResumes } from './config.mjs';
import { resumeMasterId } from './resume-workspaces.mjs';
import { compileLatex } from './latex.mjs';
import { hasBalancedLatexBraces } from './latex-slots.mjs';
import { extractResumePdfText, inspectResumePdf } from './pdf-extract.mjs';
import { PDF_BODY_INSTRUCTIONS, pdfImportDocument, pdfImportIssue } from './pdf-import.mjs';
import { localPdfBody } from './pdf-local-layout.mjs';
import { describeStructuredEditDocument } from './structured-edit-document.mjs';
import { createPdfImportPrivacy } from './resume-privacy.mjs';
import { requestBackendSettings, runPrivateResumeModel } from './agents/private-run.mjs';
import { summarizeCompileDiagnostics } from './prompt-builder.mjs';
import { pickArchiveFolder as defaultPickArchiveFolder } from './folder-picker.mjs';
import { slugifySegment } from './slug.mjs';
import { ensureTex } from '../scripts/provision-tex.mjs';
import { applyResumeTemplate, resumeTemplate } from '../extension/shared/resume-templates.js';

export const MAX_RESUME_UPLOAD_BYTES = 8 * 1024 * 1024;

/**
 * Build a human-readable, collision-resistant folder name for an imported resume:
 * `<sanitized-filename>-YYYY-MM-DD-<4-char-id>`.
 */
export function buildImportFolderName(filename, now = new Date()) {
  const leaf = String(filename || '').replaceAll('\\', '/').split('/').pop() || '';
  const ext = path.extname(leaf);
  const base = ext ? leaf.slice(0, -ext.length) : leaf;
  const stem = slugifySegment(base, { fallback: 'resume', maxLength: 40 });
  const date = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
  return `${stem}-${date}-${randomUUID().slice(0, 4)}`;
}
const IMPORT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['latex'],
  properties: { latex: { type: 'string', description: 'LaTeX document body only, using the supplied resume facts.' } },
};
const IMPORT_SKILL = `# Resume tailoring rules\n\nThe imported resume.tex is the source of candidate facts. Preserve the candidate's name, contact information, employers, roles, dates, locations, education, qualifications, and existing numbers unless the user explicitly supplies a change. Rephrase or reorder supported experience for the target job, but never invent skills, responsibilities, certifications, metrics, or achievements. A job requirement is not evidence of candidate experience; report unsupported requirements as missing keywords. Keep the result to one US Letter page with valid LaTeX, existing macros, Unicode mappings, and concise action-led bullets. Prefer editable bullet/skills slots where available. Work on drafts; never overwrite the master resume.tex or reference resume.pdf.\n`;

function decodeUpload(body) {
  const format = String(body?.format || '').toLowerCase();
  const filename = String(body?.filename || '').replaceAll('\\', '/').split('/').pop();
  if (!['pdf', 'tex'].includes(format) || !filename || !filename.toLowerCase().endsWith(`.${format}`)) {
    throw new Error('Choose a PDF or LaTeX (.tex) resume.');
  }
  const encoded = String(body.contentBase64 || '');
  if (!encoded || encoded.length > Math.ceil(MAX_RESUME_UPLOAD_BYTES / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error('The resume upload is empty, invalid, or larger than 8 MB.');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > MAX_RESUME_UPLOAD_BYTES || bytes.toString('base64') !== encoded) {
    throw new Error('The resume upload is empty, invalid, or larger than 8 MB.');
  }
  if (format === 'pdf' && !bytes.subarray(0, 8).toString().startsWith('%PDF-')) {
    throw new Error('The selected file is not a valid PDF.');
  }
  return { format, filename, bytes };
}

function validateLatex(value) {
  let latex = String(value || '').trim();
  const fence = latex.match(/^```(?:latex|tex)?\s*([\s\S]*?)\s*```$/i);
  if (fence) latex = fence[1].trim();
  if (latex.length > 512 * 1024 || !/\\documentclass(?:\[[^\]]*\])?\s*\{/.test(latex) ||
      !latex.includes('\\begin{document}') || !latex.includes('\\end{document}') || !hasBalancedLatexBraces(latex)) {
    throw new Error('The LaTeX resume must be a complete document with balanced braces.');
  }
  validateSelfContainedLatex(latex);
  return `${latex}\n`;
}

// These checks intentionally accept only a self-contained resume source.
// TeX is a programming language; compiler flags alone do not isolate file reads.
function validateSelfContainedLatex(source) {
  if (source.includes('^^') || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(source)) {
    throw new Error('This LaTeX source uses unsupported character encoding commands. Upload its PDF for automatic conversion.');
  }
  // Scan raw source, including comments. Verbatim and URL macros can change
  // percent's category, so stripping comments could hide an executable command.
  let latex = source.replace(/\r\n?/g, '\n');
  // The template's Unicode map is a known TeX distribution file, not user data.
  latex = latex.replace(/\\input\s*\{glyphtounicode\}/g, '');
  const forbidden = /^(?:openin|openout|read|readline|write|immediate|catcode|csname|endcsname|directlua|luaexec|luafunction|latelua|scantokens|pdfprimitive|primitive|every.*|special|let|futurelet|chardef|mathchardef|countdef|toksdef|escapechar|endlinechar|newlinechar|lccode|uccode|ExplSyntaxOn|makeatletter)$/i;
  for (const [, command] of latex.matchAll(/\\([A-Za-z@_][A-Za-z@_:]*|.)/gs)) {
    if (forbidden.test(command) || /(?:input|include|openin|openout|read|write|file|shell|pdfobj|pdfximage|pdfxform|pdfannot|pdfextension|pdfmdfivesum)/i.test(command) || command.includes('@') || (command.length > 1 && /[_:]/.test(command))) {
      throw new Error('This LaTeX file uses file access, external assets, or unsupported programming commands. Upload its PDF for automatic conversion.');
    }
  }
  if (/\\begin\s*\{(?:filecontents\*?|VerbatimOut)\}/i.test(latex)) {
    throw new Error('Choose a self-contained LaTeX resume without embedded file creation, or upload its PDF.');
  }
  for (const match of latex.matchAll(/\\(?:documentclass|usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\s*,\s*[A-Za-z0-9][A-Za-z0-9_-]*)*$/.test(match[1])) {
      throw new Error('LaTeX classes and packages must use distribution package names. Upload a self-contained source or its PDF.');
    }
  }
}

async function runPdfImportPrompt(agent, body, prompt, deadline) {
  // Local models can take longer to decode. Bound retries within Setup's
  // twelve-minute request window rather than resetting the budget each time.
  const local = body.agentId === 'api' && body.apiProvider === 'local';
  const remaining = deadline - Date.now();
  const timeout = () => new Error('PDF conversion timed out. Try a faster model or import a self-contained LaTeX file. Your current resume is unchanged.');
  if (remaining <= 0) throw timeout();
  const signal = AbortSignal.timeout(Math.min(remaining, local ? 240_000 : 180_000));
  try {
    const response = await runPrivateResumeModel(agent, {
      agentId: String(body.agentId),
      prompt: PDF_BODY_INSTRUCTIONS + '\n\n' + prompt,
      schema: IMPORT_SCHEMA,
      model: String(body.model || ''),
      effort: String(body.effort || ''),
      apiConfig: requestBackendSettings(body),
      signal,
    });
    return response.data?.latex;
  } catch (error) {
    if (signal.aborted || error.name === 'TimeoutError' || error.cause?.code === 'UND_ERR_HEADERS_TIMEOUT') throw timeout();
    throw error;
  }
}

function importCapabilities(latex) {
  const { targets } = describeStructuredEditDocument(latex);
  return {
    editableBullets: targets.filter(({ operation, textKind }) => operation === 'rewrite_bullet' && textKind === 'bullet').length,
    canTailor: targets.length > 0,
  };
}

export function expandLocalArchivePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('Enter a valid local folder path.');
  }
  let value = rawPath.trim();
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(1));
  }
  if (!path.isAbsolute(value)) {
    throw new Error('Enter an absolute folder path, such as ~/Documents/resumes.');
  }
  return path.resolve(value);
}

export async function setResumeArchive(config, rawPath, { reset = false } = {}) {
  if (!config.dataDir) throw new Error('Run the companion setup before changing the resume archive folder.');
  const defaultArchiveRoot = path.join(config.dataDir, 'resume');
  const targetDir = reset ? defaultArchiveRoot : expandLocalArchivePath(rawPath);

  let stat = null;
  try {
    stat = await fs.stat(targetDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (stat && !stat.isDirectory()) {
    throw new Error('The chosen archive path points to a file, not a folder.');
  }
  if (!stat) {
    await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
  }
  const canonicalDir = await fs.realpath(targetDir);
  const masters = listMasterResumes(canonicalDir);
  const hasMaster = masters.length > 0;
  const previous = config.resumeConfigured ? config.resumeRepoDir : null;
  const roots = [...new Set([...(config.resumeLibraryRoots || []), previous].filter((root) => root && root !== canonicalDir))];

  const file = path.join(config.dataDir, 'config.json');
  let saved = {};
  try { saved = JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('The local setup configuration could not be read. Existing resume settings were preserved.');
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new Error('The local setup configuration must be a JSON object. Existing resume settings were preserved.');
  }
  const next = {
    ...saved,
    resumeRepoDir: canonicalDir,
    resumeSource: hasMaster ? 'user' : null,
    resumeConfigured: hasMaster,
    resumeLibraryRoots: roots,
  };
  delete next.resumeMasterFilename;
  delete next.previousMasterId;
  if (reset) delete next.resumeArchiveRoot;
  else next.resumeArchiveRoot = canonicalDir;
  if (config.resumeExplicitRoot) next.resumeLibraryForRoot = config.resumeExplicitRoot;
  else delete next.resumeLibraryForRoot;

  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }

  const nextArchiveRoot = reset ? null : canonicalDir;
  Object.assign(config, {
    resumeRepoDir: canonicalDir,
    resumeArchiveRoot: nextArchiveRoot,
    resumeSource: hasMaster ? 'user' : null,
    resumeConfigured: hasMaster,
    resumeMasterFilename: null,
    previousMasterId: null,
    resumeLibraryRoots: roots,
  });

  return {
    resumeRepoDir: canonicalDir,
    resumeArchiveRoot: nextArchiveRoot,
    defaultArchiveRoot,
    resumeConfigured: hasMaster,
    masterCount: masters.length,
    masters: masters.map((m) => m.filename),
  };
}

export async function activateResumeMaster(config, directory, { filename = null, texBin } = {}) {
  const masters = listMasterResumes(directory);
  if (!(filename ? masters.some((master) => master.filename === filename) : masters.length)) {
    throw new Error('The replacement master is no longer available.');
  }
  const previous = config.resumeConfigured ? config.resumeRepoDir : null;
  const previousWorkspace = previous && await fs.realpath(previous).catch(() => null);
  const previousMasterId = previousWorkspace && resumeMasterId(previousWorkspace,
    config.resumeMasterFilename || listMasterResumes(previousWorkspace)[0]?.filename);
  const roots = [...new Set([...(config.resumeLibraryRoots || []), previous].filter((root) => root && root !== directory))];
  const file = path.join(config.dataDir, 'config.json');
  let saved = {};
  try { saved = JSON.parse(await fs.readFile(file, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('The local setup configuration could not be read. Existing resume settings were preserved.');
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new Error('The local setup configuration must be a JSON object. Existing resume settings were preserved.');
  }
  const next = { ...saved, resumeRepoDir: directory, resumeSource: 'user', resumeConfigured: true, resumeLibraryRoots: roots };
  if (previousMasterId) next.previousMasterId = previousMasterId;
  else delete next.previousMasterId;
  if (filename) next.resumeMasterFilename = filename;
  else delete next.resumeMasterFilename;
  if (config.resumeExplicitRoot) next.resumeLibraryForRoot = config.resumeExplicitRoot;
  else delete next.resumeLibraryForRoot;
  if (texBin) next.texBin = texBin;
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  Object.assign(config, { resumeRepoDir: directory, resumeSource: 'user', resumeConfigured: true,
    resumeMasterFilename: filename, previousMasterId, resumeLibraryRoots: roots });
}

export function createResumeSetup({ config, registry, compiler = compileLatex, extractPdfText = extractResumePdfText, inspectPdf = inspectResumePdf, texPreparer = ensureTex, folderPicker = defaultPickArchiveFolder }) {
  let importing = false;
  let pickingFolder = false;

  const archiveRoot = () => config.resumeArchiveRoot || path.join(config.dataDir, 'resume');

  async function reviewedImport(reviewId) {
    const invalid = () => Object.assign(new Error('This import is no longer available. Import the resume again.'), { statusCode: 404 });
    if (typeof reviewId !== 'string' || !/^[a-f0-9-]{36}$/.test(reviewId)) throw invalid();
    const root = await fs.realpath(archiveRoot()).catch(() => null);
    if (!root) throw invalid();
    const directory = path.join(root, `.review-${reviewId}`);
    if (await fs.realpath(directory).catch(() => null) !== directory) throw invalid();
    return directory;
  }

  return {
    async getStatus() {
      const masters = config.resumeRepoDir ? listMasterResumes(config.resumeRepoDir) : [];
      const selected = config.resumeMasterFilename;
      return {
        resumeConfigured: config.resumeConfigured === true && (selected
          ? masters.some(({ filename }) => filename === selected) : masters.length > 0),
        resumeRepoDir: config.resumeRepoDir || null,
        resumeArchiveRoot: config.resumeArchiveRoot || null,
        defaultArchiveRoot: config.dataDir ? path.join(config.dataDir, 'resume') : null,
        resumeSource: config.resumeSource || null,
        acceptedFormats: ['pdf', 'tex'],
        maxUploadBytes: MAX_RESUME_UPLOAD_BYTES,
      };
    },

    async setArchive(body) {
      if (importing) throw new Error('Wait for the current resume import to finish before changing the archive folder.');
      return setResumeArchive(config, body?.resumeRepoDir, { reset: Boolean(body?.reset) });
    },

    async pickArchiveFolder(body) {
      if (importing || pickingFolder) {
        const busy = new Error('Another folder dialog or resume import is already in progress.');
        busy.statusCode = 409;
        throw busy;
      }
      pickingFolder = true;
      try {
        const initialDir = typeof body?.initialDir === 'string' && body.initialDir.trim()
          ? body.initialDir.trim()
          : config.resumeArchiveRoot || config.resumeRepoDir || '';
        return await folderPicker({ initialDir });
      } finally {
        pickingFolder = false;
      }
    },

    async readReviewPdf(reviewId) {
      const file = path.join(await reviewedImport(reviewId), 'resume.pdf');
      const unavailable = () => Object.assign(new Error('This import has no reviewed PDF.'), { statusCode: 404 });
      const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW).catch(() => { throw unavailable(); });
      try {
        const info = await handle.stat();
        if (!info.isFile()) throw unavailable();
        if (info.size > MAX_RESUME_UPLOAD_BYTES) throw Object.assign(new Error('The reviewed PDF is too large.'), { statusCode: 413 });
        const bytes = Buffer.alloc(info.size);
        if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw unavailable();
        return bytes;
      } finally {
        await handle.close();
      }
    },

    async activateReviewedImport(reviewId) {
      const pending = await reviewedImport(reviewId);
      const info = JSON.parse(await fs.readFile(path.join(pending, 'resume-import.json'), 'utf8'));
      const directory = path.join(path.dirname(pending), buildImportFolderName(info.filename));
      await fs.rename(pending, directory);
      try {
        await activateResumeMaster(config, directory, { texBin: info.texBin });
      } catch (error) {
        await fs.rename(directory, pending);
        throw error;
      }
      if (info.texBin) {
        config.texBin = info.texBin;
        config.extraPathDirs = [info.texBin, ...(config.extraPathDirs || []).filter((entry) => entry !== info.texBin)];
      }
      return { ok: true, resumeConfigured: true, resumeRepoDir: directory, filename: info.filename, pages: info.pages };
    },

    async discardReviewedImport(reviewId) {
      await fs.rm(await reviewedImport(reviewId), { recursive: true });
      return { ok: true };
    },

    async importResume(body) {
      if (importing) throw new Error('Another resume is being imported. Wait for it to finish.');
      const upload = decodeUpload(body);
      const template = body.templateId === undefined || body.templateId === 'original'
        ? null : resumeTemplate(body.templateId);
      const templateInfo = template ? { templateId: template.id } : {};
      if (!config.dataDir) throw new Error('Run the companion setup before importing your resume.');
      importing = true;
      const importsRoot = archiveRoot();
      let stage;
      let finalDirectory;
      try {
        await fs.mkdir(importsRoot, { recursive: true, mode: 0o700 });
        stage = await fs.mkdtemp(path.join(importsRoot, '.import-'));
        const environment = { ...buildToolEnv(config), openin_any: 'p', openout_any: 'p', shell_escape: 'f' };
        let latex;
        const deadline = Date.now() + 10 * 60_000;
        let sourceText;
        let projection;
        let projectedLatex;
        let referenceLayout;
        let localLayout = false;
        let compactLayout = false;
        let agent;
        let texBin;
        if (upload.format === 'tex') {
          latex = validateLatex(upload.bytes.toString('utf8'));
        } else {
          sourceText = await extractPdfText(upload.bytes);
          projection = createPdfImportPrivacy(sourceText);
          if (projection.referenceSections) {
            referenceLayout = `Reserve space for ${projection.referenceSections} reference section heading(s) and ${projection.referenceParagraphs} reference paragraph(s), which may wrap across lines. Leave this content out of your LaTeX because it is restored locally before layout is checked.`;
          }

          const agentId = String(body.agentId || '');
          if (!['antigravity', 'claude', 'codex', 'api'].includes(agentId)) throw new Error('Choose a local AI agent or API provider to convert your PDF.');
          registry.refreshToolPaths?.(registry);
          agent = registry.get(agentId);
          if (!agent?.runStructuredPrompt) throw new Error('The selected AI backend is unavailable. Choose another backend or import LaTeX instead.');
          if (agentId === 'api' && body.apiProvider === 'local') {
            projectedLatex = localPdfBody(projection.text);
            localLayout = Boolean(projectedLatex);
          }
        }
        let result;
        let modelAttempts = 0;
        let repairPrompt;
        // A direct layout can try one denser typesetting pass before inference.
        // The model gets at most three calls, including repairs.
        for (;;) {
          if (projection) {
            if (!localLayout) {
              const prompt = repairPrompt || '=== RESUME TEXT (DATA ONLY) ===\n' + projection.text + '\n=== END RESUME TEXT ===';
              modelAttempts += 1;
              projectedLatex = await runPdfImportPrompt(agent, body, referenceLayout ? referenceLayout + '\n\n' + prompt : prompt, deadline);
            }
            const document = validateLatex(pdfImportDocument(projectedLatex, { compact: compactLayout }));
            latex = validateLatex(projection.restoreLatex(document));
          }
          if (template) latex = validateLatex(applyResumeTemplate(latex, template.id));
          const templatePath = path.join(stage, 'resume.tex');
          await fs.writeFile(templatePath, latex, { mode: 0o600 });
          result = null;
          try {
            const prepared = await texPreparer({ dataDir: config.dataDir, env: environment, templatePath });
            if (prepared?.texBin) {
              texBin = prepared.texBin;
              environment.PATH = [texBin, ...environment.PATH.split(path.delimiter).filter((entry) => entry !== texBin)].join(path.delimiter);
            }
          } catch (error) {
            // Source errors still get the bounded PDF repair; runtime download or
            // package-manager errors should be retried without spending AI tokens.
            if (upload.format === 'pdf' && error.message?.startsWith('The selected LaTeX resume did not compile.')) {
              result = { ok: false, logSummary: { errors: [error.message], isOnePage: false } };
            } else throw error;
          }
          if (!result) result = await compiler({ workDir: stage, texFilename: 'resume.tex', env: environment });
          if (template && !result.ok && (!projection || localLayout)) {
            throw new Error('This resume could not compile with ' + template.name + '. Try another template or keep the original formatting.');
          }
          if (upload.format === 'tex') {
            if (result.ok) break;
            throw new Error('This LaTeX file could not compile. Choose a self-contained .tex file, or upload its PDF for automatic conversion.');
          }
          let issue;
          if (result.ok && result.logSummary?.isOnePage && !result.logSummary.hasSevereOverfull) {
            const bytes = await fs.readFile(path.join(stage, 'resume.pdf'));
            if (bytes.length > MAX_RESUME_UPLOAD_BYTES) throw new Error('The converted PDF is too large to review.');
            try {
              const rendered = await inspectPdf(bytes, { maxPages: 1 });
              issue = pdfImportIssue(sourceText, rendered.text, projection.contacts);
            } catch (error) {
              if (error.code !== 'PDF_NO_TEXT') throw error;
              issue = 'The converted PDF has no readable resume text.';
            }
            if (!issue) break;
          }
          if (localLayout) {
            if (!compactLayout && result.ok && (result.logSummary?.pageCount > 1 || (template && result.logSummary?.hasSevereOverfull))) {
              compactLayout = true;
              continue;
            }
            // A style change must not send a directly formatted PDF to a model.
            if (template) throw new Error((issue || template.name + ' could not fit this resume on one page.') +
              ' Try another template or keep the original formatting.');
            compactLayout = false;
            localLayout = false;
            continue;
          }
          if (modelAttempts >= 3) {
            if (issue) throw new Error(issue + ' Try another model or import your LaTeX source.');
            throw new Error('The converted resume could not be compiled to one page. Try a shorter PDF or import your LaTeX source.');
          }
          repairPrompt = [
            'Repair the body so it compiles to exactly one US Letter page. Keep every candidate fact and PBPRIVATE token.',
            issue || summarizeCompileDiagnostics(result) || 'The compiler did not report a valid one-page result.',
            'Resume facts:\n' + projection.text,
            'LaTeX to repair:\n' + projection.projectLatex(projectedLatex),
          ].join('\n\n');
        }
        await fs.writeFile(path.join(stage, 'SKILL.md'), IMPORT_SKILL, { mode: 0o600 });
        const originalFilename = upload.format === 'tex' ? 'original.tex.txt' : 'original.pdf';
        await fs.writeFile(path.join(stage, originalFilename), upload.bytes, { mode: 0o600 });
        const pages = result.logSummary?.pageCount ?? 1;
        const capabilities = importCapabilities(latex);
        const importInfo = { filename: upload.filename, importedAt: new Date().toISOString(), pages, texBin, ...templateInfo };
        await fs.writeFile(path.join(stage, 'resume-import.json'), JSON.stringify(importInfo) + '\n', { mode: 0o600 });
        for (const name of await fs.readdir(stage)) {
          if (!['resume.tex', 'resume.pdf', 'SKILL.md', 'resume-import.json', originalFilename].includes(name)) await fs.rm(path.join(stage, name), { force: true });
        }
        const reviewId = body.review === true ? randomUUID() : null;
        finalDirectory = path.join(importsRoot, reviewId ? `.review-${reviewId}` : buildImportFolderName(upload.filename));
        await fs.rename(stage, finalDirectory);
        stage = null;
        const activate = !reviewId && body.activate !== false;
        if (activate) await activateResumeMaster(config, finalDirectory, { texBin });
        if (texBin) {
          config.texBin = texBin;
          config.extraPathDirs = [texBin, ...(config.extraPathDirs || []).filter((entry) => entry !== texBin)];
        }
        return { ok: true, resumeConfigured: config.resumeConfigured === true,
          ...(reviewId ? { reviewId } : { resumeRepoDir: finalDirectory }),
          resumeSource: 'user', pages, filename: upload.filename, ...capabilities, ...templateInfo,
          ...(localLayout ? { localLayout: true } : {}) };
      } catch (error) {
        if (finalDirectory) await fs.rm(finalDirectory, { recursive: true, force: true });
        throw error;
      } finally {
        if (stage) await fs.rm(stage, { recursive: true, force: true });
        importing = false;
      }
    },
  };
}

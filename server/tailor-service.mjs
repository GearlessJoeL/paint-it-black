import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildToolEnv, listMasterResumes } from './config.mjs';
import { ExperienceLibrary, ExperienceLibraryError } from './experience-library.mjs';
import { experienceProvenance, matchesSavedExperience, overlayExperience, unwrapExperience } from './experience-overlay.mjs';
import { checkLatexToolchain, compileLatex } from './latex.mjs';
import {
  extractCompatibleSlotUpdates,
  extractLatexSlots,
  sanitizeLatexCommands,
} from './latex-slots.mjs';
import {
  CHAT_OUTPUT_SCHEMA,
  FEEDBACK_OUTPUT_SCHEMA,
  STRUCTURED_CHAT_OUTPUT_SCHEMA,
  REPAIR_OUTPUT_SCHEMA,
  TAILOR_OUTPUT_SCHEMA,
  UNIFIED_OUTPUT_SCHEMA,
  buildChatPrompt,
  buildFeedbackPrompt,
  buildJobMarkdown,
  buildRepairPrompt,
  buildStructuredChatPrompt,
  buildTailorPrompt,
  selectMasterResume,
  shouldUseLatexSlots,
} from './prompt-builder.mjs';
import { ResumeEditRejected, applyAuthorizedResumeEdit, applyResumeEdits } from './resume-edits.mjs';
import { createResumePrivacy } from './resume-privacy.mjs';
import { applyStructuredEdits, describeStructuredEditDocument } from './structured-edit-document.mjs';
import {
  buildShortenTargets,
  carryChatEvidence,
  chatEvidenceScope,
  clarificationOutcome,
  findExistingBullet,
  offerSavedExperiences,
  prepareStructuredEdit,
  preserveLayoutEdit,
  rejectUncommittedEdits,
  remapTargetOnDocument,
  rememberChatMessage,
  requestedVerbatimWording,
  resolveStructuredEdit,
  tightenPlanForOnePage,
} from './structured-edit-plan.mjs';
import {
  confirmEditUnavailable,
  discardPendingEdit,
  hashSnapshot,
  invalidEditPreview,
  issuePendingEditToken,
  runPendingEditConfirmation,
  runPendingEditPreview,
} from './structured-edit-confirm.mjs';
import {
  archivePdfFilename,
  localPathStat,
  preserveLegacyOwnership,
  resolveLocalDraftDirectory,
  revisionDirectories,
} from './resume-workspaces.mjs';
import { buildOutputNames } from './slug.mjs';

function cleanLatexString(raw) {
  return sanitizeLatexCommands(raw);
}

function localEditResult(edit, intent) {
  return {
    data: {
      intent,
      reply: edit.changeSummary.join(' '),
      changeSummary: edit.changeSummary,
    },
  };
}

// Only substitute wording for the rejected operations. A writing retry cannot
// add targets, move a fact, or borrow an unrelated sentence from the same turn.
function proseRetryTargets(plan, payload, sources) {
  const requests = [];
  for (const outcome of plan?.outcomes ?? []) {
    if (outcome.kind !== 'polish_needed' && outcome.kind !== 'citation_needed') continue;
    const correctCitation = outcome.kind === 'citation_needed';
    const matches = payload.operations.filter((op) => op?.targetId === outcome.targetId && op.operation === outcome.operation);
    if (matches.length !== 1 || !Array.isArray(matches[0].facts)) continue;
    const facts = matches[0].facts;
    if (!facts.length || facts.length > 24 || !facts.every((fact) => typeof fact?.quote === 'string' &&
        fact.quote.trim() && sources.some((source) => source.id === fact.sourceId &&
          (correctCitation || source.text.includes(fact.quote))))) continue;
    requests.push({ targetId: outcome.targetId, operation: outcome.operation, correctCitation,
      ...(correctCitation && { text: matches[0].text, derivedMetric: matches[0].derivedMetric }),
      facts: facts.map(({ sourceId, quote, claim }) => ({ sourceId, quote, ...(correctCitation && { claim }) })) });
  }
  return requests;
}

function replaceProseOperations(payload, retry, requests) {
  if (retry?.intent !== 'edit' || retry.baseRevision !== payload.baseRevision || !Array.isArray(retry.operations)) return payload;
  const operations = payload.operations.map((original) => {
    const request = requests.find((r) => r.targetId === original?.targetId && r.operation === original?.operation);
    if (!request) return original;
    const matches = retry.operations.filter((op) => op?.targetId === request.targetId && op.operation === request.operation);
    const next = matches.length === 1 && matches[0];
    if (!Array.isArray(next?.facts) || !next.facts.length || next.facts.length > 24) return original;
    const covers = (allowed, fact) => typeof fact?.quote === 'string' && Boolean(fact.quote.trim()) &&
      allowed.sourceId === fact.sourceId && allowed.quote.includes(fact.quote);
    if (request.correctCitation) {
      // Keep the exact proposed wording and change its citations only. The
      // normal verifier still checks the sources, wording, scope and role.
      if (next.text !== original.text || next.facts.length !== request.facts.length ||
          !request.facts.every((allowed, index) => allowed.sourceId === next.facts[index]?.sourceId &&
            allowed.claim === next.facts[index]?.claim)) return original;
      return { ...original, facts: next.facts };
    }
    if (!next.facts.every((fact) => request.facts.some((allowed) => covers(allowed, fact))) ||
        !request.facts.every((allowed) => next.facts.some((fact) => covers(allowed, fact)))) return original;
    return { ...next, riskLevel: 'needs_review', reviewReason: 'Review how your note reads in this section.' };
  });
  return { ...payload, operations };
}

function revisionConflict() {
  return Object.assign(new Error('The active resume changed. Reopen the draft and try the edit again.'), {
    code: 'RESUME_VERSION_CONFLICT',
    statusCode: 409,
  });
}

function protectedSlotIdsForEdit(baseTex, editedTex) {
  const before = extractLatexSlots(baseTex).slots.filter(({ kind }) => kind === 'bullet');
  const after = extractLatexSlots(editedTex).slots.filter(({ kind }) => kind === 'bullet');
  const beforeContents = new Set(before.map(({ content }) => content));
  const protectedIds = new Set();
  for (let i = 0; i < after.length; i += 1) {
    const slot = after[i];
    if (!beforeContents.has(slot.content) || (before[i]?.id === slot.id && before[i].content !== slot.content)) {
      protectedIds.add(slot.id);
    }
  }
  return protectedIds;
}

function resumePageOverflow(summary) {
  return Object.assign(new Error('The resume does not fit on one page. No replacement was saved.'), {
    code: 'RESUME_PAGE_OVERFLOW',
    layout: { pageCount: summary.pageCount, overfull: summary.hasSevereOverfull },
  });
}

// Stage the archive files and replace metadata last. Recover from a failed rename
// without changing the active draft or leaving a partially published set of files.
async function publishArchiveFiles(files, checkBase) {
  const suffix = `.${crypto.randomUUID()}.tmp`;
  const staged = Array.from(files, ([filename, input]) => ({
    filename, input, next: filename + suffix, backup: filename + '.bak' + suffix,
  }));
  const installed = [];
  try {
    for (const entry of staged) {
      const existing = await localPathStat(entry.filename);
      if (existing && !existing.isFile()) throw new Error('Resume archive contains an unsafe file path.');
      entry.hadOriginal = Boolean(existing);
      if (existing) await fs.copyFile(entry.filename, entry.backup, fsSync.constants.COPYFILE_EXCL);
      if (entry.input.source) {
        await fs.copyFile(entry.input.source, entry.next, fsSync.constants.COPYFILE_EXCL);
      } else {
        await fs.writeFile(entry.next, entry.input.data ?? entry.input.text, { flag: 'wx', mode: 0o600 });
      }
    }
    await checkBase();
    for (const entry of staged) {
      await fs.rename(entry.next, entry.filename);
      installed.push(entry);
    }
  } catch (error) {
    const rollback = await Promise.allSettled(installed.map((entry) => entry.hadOriginal
      ? fs.rename(entry.backup, entry.filename)
      : fs.rm(entry.filename, { force: true })));
    for (const [index, result] of rollback.entries()) {
      if (result.status === 'rejected') installed[index].retainBackup = true;
    }
    throw error;
  } finally {
    await Promise.allSettled(staged.flatMap(({ next, backup, retainBackup }) =>
      (retainBackup ? [next] : [next, backup]).map((file) => fs.rm(file, { force: true }))));
  }
}

function noteExperience(payload, experience) {
  if (!experience) return;
  const note = 'Used a confirmed bullet from your experience library.';
  payload.changeSummary = [...(payload.changeSummary || []), note];
  if (payload.reply) payload.reply += ' ' + note;
}

function assertValidLatexSkeleton(tex) {
  if (
    !tex ||
    !tex.includes('\\documentclass') ||
    !tex.includes('\\begin{document}') ||
    !tex.includes('\\end{document}')
  ) {
    throw new Error(
      'Generated LaTeX is incomplete (missing \\documentclass, \\begin{document}, or \\end{document}).',
    );
  }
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

function extractSourceUrlFromJobMd(jobMd) {
  const text = String(jobMd || '');
  const idx = text.indexOf('## Original Job Description');
  const header = idx === -1 ? text : text.slice(0, idx);
  const match = /^\*\*Source:\*\*[ \t]*([^\r\n]+)/mu.exec(header);
  return match ? safeHttpUrl(match[1]) : '';
}

function extractJdFromJobMd(jobMd) {
  const text = String(jobMd || '');
  const marker = '## Original Job Description';
  const idx = text.indexOf(marker);
  if (idx !== -1) {
    return text.slice(idx + marker.length).trim();
  }
  return text.trim();
}

async function readArchiveFile(filename, encoding) {
  if (!(await localPathStat(filename))?.isFile()) throw new Error('Resume archive file is unavailable.');
  return fs.readFile(filename, encoding);
}

async function assertArchiveFiles(directory, filenames) {
  for (const filename of new Set(filenames)) {
    const stat = await localPathStat(path.join(directory, filename));
    if (stat && !stat.isFile()) throw new Error('Resume archive contains an unsafe file path.');
  }
}

async function readArchiveMetadata(filename) {
  try {
    const metadata = JSON.parse(await readArchiveFile(filename, 'utf8'));
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : null;
  } catch {
    return null;
  }
}

export class TailorService {
  constructor({ config, registry, experienceLibrary }) {
    this.config = config;
    this.env = buildToolEnv(config);
    this.registry = registry;
    this.experienceLibrary = experienceLibrary || (config.dataDir ? new ExperienceLibrary({ dataDir: config.dataDir }) : null);
    this.jobs = new Map();
  }

  async #revisionFromDir(directory, version) {
    const texPath = path.join(directory, `v${version}.tex`);
    const pdfPath = path.join(directory, `v${version}.pdf`);
    const [metadata, tex, pdf] = await Promise.all([
      readArchiveMetadata(path.join(directory, `v${version}.json`)),
      localPathStat(texPath),
      localPathStat(pdfPath),
    ]);
    if (!metadata || !tex?.isFile() || (!pdf?.isFile() && metadata.hasPdf !== false)) return null;
    return { metadata, texPath, pdfPath: pdf?.isFile() && metadata.hasPdf !== false ? pdfPath : null };
  }

  async #collectRevisions(folderSlug, { scopedDir, legacyDir, legacyOwned }) {
    const revisions = new Map();
    for (const directory of legacyOwned ? [legacyDir, scopedDir] : [scopedDir]) {
      if (!(await localPathStat(directory))?.isDirectory()) continue;
      const entries = await fs.readdir(directory);
      for (const name of entries) {
        const match = name.match(/^v([1-9]\d*)\.json$/);
        const version = Number(match?.[1]);
        if (!Number.isSafeInteger(version)) continue;
        const snapshot = await this.#revisionFromDir(directory, version);
        if (!snapshot) continue;
        revisions.set(version, {
          ...snapshot.metadata,
          version,
          hasPdf: Boolean(snapshot.pdfPath),
          pdfUrl: snapshot.pdfPath ? `/api/tailored/${folderSlug}/revisions/${version}/pdf` : null,
        });
      }
    }
    return [...revisions.values()].sort((a, b) => a.version - b.version);
  }

  async listRevisions(folderSlug) {
    return this.#collectRevisions(folderSlug, await revisionDirectories(this.config, folderSlug));
  }

  async #saveRevisionSnapshot({ folderSlug, texContent, pdfPath, pdfBytes, meta, minimumVersion = 1 }) {
    const directories = await revisionDirectories(this.config, folderSlug);
    const revDir = directories.scopedDir;
    await fs.mkdir(revDir, { recursive: true });

    const existing = await this.#collectRevisions(folderSlug, directories);
    // Reserve incomplete filenames as well so a interrupted write cannot be overwritten.
    let highestVersion = existing.at(-1)?.version || 0;
    for (const folder of directories.legacyOwned ? [directories.legacyDir, revDir] : [revDir]) {
      for (const name of await fs.readdir(folder)) {
        const version = Number(name.match(/^v([1-9]\d*)\.(?:tex|pdf|json)$/)?.[1]);
        if (Number.isSafeInteger(version)) highestVersion = Math.max(highestVersion, version);
      }
    }
    const nextVersion = Math.max(highestVersion + 1, minimumVersion);
    if (!Number.isSafeInteger(nextVersion)) throw new Error('Revision limit reached.');

    const revTexPath = path.join(revDir, `v${nextVersion}.tex`);
    const revPdfPath = path.join(revDir, `v${nextVersion}.pdf`);
    const revMetaPath = path.join(revDir, `v${nextVersion}.json`);

    const snapshotMeta = {
      version: nextVersion,
      createdAt: meta.createdAt || new Date().toISOString(),
      feedback: meta.feedback || '',
      mode: meta.mode || (nextVersion === 1 ? 'initial' : 'iterate'),
      hasPdf: Boolean(pdfPath || pdfBytes),
      pageCount: meta.pageCount ?? null,
      overfullHboxCount: meta.overfullHboxCount ?? 0,
      pdfFilename: meta.pdfFilename || `resume-${folderSlug}.pdf`,
      matchedKeywords: Array.isArray(meta.matchedKeywords) ? meta.matchedKeywords : [],
      missingKeywords: Array.isArray(meta.missingKeywords) ? meta.missingKeywords : [],
      changeSummary: Array.isArray(meta.changeSummary) ? meta.changeSummary : [],
      ...(Array.isArray(meta.editOutcomes) && { editOutcomes: meta.editOutcomes }),
      ...(safeHttpUrl(meta.sourceUrl) && { sourceUrl: safeHttpUrl(meta.sourceUrl) }),
      experience: meta.experience || null,
    };

    const created = [];
    const write = async (filename, data) => {
      const file = await fs.open(filename, 'wx', 0o600);
      created.push(filename);
      try { await file.writeFile(data); } finally { await file.close(); }
    };
    try {
      await write(revTexPath, texContent);
      if (pdfBytes) await write(revPdfPath, pdfBytes);
      else if (pdfPath) {
        await fs.copyFile(pdfPath, revPdfPath, fsSync.constants.COPYFILE_EXCL);
        created.push(revPdfPath);
      }
      await write(revMetaPath, JSON.stringify(snapshotMeta, null, 2) + '\n');
    } catch (error) {
      await Promise.allSettled(created.map((filename) => fs.rm(filename, { force: true })));
      throw error;
    }

    return {
      version: nextVersion,
      revisions: [...existing, { ...snapshotMeta, pdfUrl: snapshotMeta.hasPdf ? `/api/tailored/${folderSlug}/revisions/${nextVersion}/pdf` : null }],
      rollback: () => Promise.allSettled(created.map((file) => fs.rm(file, { force: true }))),
    };
  }

  async #getRevision(folderSlug, version, directories) {
    const { scopedDir, legacyDir, legacyOwned } = directories || await revisionDirectories(this.config, folderSlug);
    const scoped = await this.#revisionFromDir(scopedDir, version);
    return scoped || (legacyOwned ? this.#revisionFromDir(legacyDir, version) : null);
  }

  async resolveRevisionPdf(folderSlug, version) {
    const verNum = Number(version);
    if (!Number.isSafeInteger(verNum) || verNum < 1) return null;

    const revision = await this.#getRevision(folderSlug, verNum);
    const pdfFilename = archivePdfFilename(revision?.metadata.pdfFilename, `resume-${folderSlug}.pdf`);
    return revision?.pdfPath ? { pdfPath: revision.pdfPath, pdfFilename, version: verNum } : null;
  }

  async restoreRevision(folderSlug, version) {
    const verNum = Number(version);
    if (!Number.isSafeInteger(verNum) || verNum < 1) {
      throw new Error('Invalid revision number');
    }

    const targetDir = await resolveLocalDraftDirectory(this.config.resumeRepoDir, folderSlug);
    const directories = await preserveLegacyOwnership(this.config, folderSlug);
    const revision = await this.#getRevision(folderSlug, verNum, directories);
    if (!revision) throw new Error('Resume revision not found.');
    if (!revision.pdfPath) throw Object.assign(new Error('This revision has no PDF to restore.'), { statusCode: 409 });
    const revMeta = revision.metadata;
    const texContent = await readArchiveFile(revision.texPath, 'utf8');
    const existingMetaPath = path.join(targetDir, 'metadata.json');
    const existingMeta = await readArchiveMetadata(existingMetaPath) || {};
    const pdfFilename = archivePdfFilename(existingMeta.pdfFilename,
      archivePdfFilename(revMeta.pdfFilename, `resume-${folderSlug}.pdf`));
    const texPath = path.join(targetDir, 'resume.tex');
    const standardPdfPath = path.join(targetDir, 'resume.pdf');
    const namedPdfPath = path.join(targetDir, pdfFilename);

    await assertArchiveFiles(targetDir, ['metadata.json', 'resume.tex', 'resume.pdf', pdfFilename]);
    await fs.mkdir(targetDir, { recursive: true });
    await Promise.all([
      fs.writeFile(texPath, texContent, 'utf8'),
      ...[...new Set([standardPdfPath, namedPdfPath])].map((destination) => fs.copyFile(revision.pdfPath, destination)),
    ]);

    const stat = await fs.stat(namedPdfPath);
    const revisions = await this.#collectRevisions(folderSlug, directories);
    const updatedMeta = {
      ...existingMeta,
      folderSlug,
      pdfFilename,
      wslDir: targetDir,
      texPath,
      pdfPath: namedPdfPath,
      standardPdfPath,
      pdfSizeBytes: stat.size,
      pageCount: revMeta.pageCount ?? existingMeta.pageCount ?? 1,
      isOnePage: (revMeta.pageCount ?? 1) === 1,
      overfullHboxCount: revMeta.overfullHboxCount ?? 0,
      matchedKeywords: revMeta.matchedKeywords || existingMeta.matchedKeywords || [],
      missingKeywords: revMeta.missingKeywords || existingMeta.missingKeywords || [],
      changeSummary: revMeta.changeSummary || existingMeta.changeSummary || [],
      editOutcomes: revMeta.editOutcomes || [],
      experience: revMeta.experience || null,
      activeVersion: verNum,
      updatedAt: new Date().toISOString(),
      downloadUrl: `/api/tailored/${folderSlug}/pdf`,
      tailoredDownloadUrl: `/api/tailored/${folderSlug}/pdf`,
    };

    await fs.writeFile(existingMetaPath, JSON.stringify(updatedMeta, null, 2) + '\n', 'utf8');
    return { ...updatedMeta, revisions };
  }

  async getTailoredDetails(folderSlug) {
    const targetDir = await resolveLocalDraftDirectory(this.config.resumeRepoDir, folderSlug).catch(() => null);
    if (!targetDir) return null;
    const metaPath = path.join(targetDir, 'metadata.json');
    const jobMdPath = path.join(targetDir, 'job.md');
    const texPath = path.join(targetDir, 'resume.tex');

    const meta = await readArchiveMetadata(metaPath);
    const resolvedPdf = await this.resolveHistoryPdf(folderSlug);
    const texStat = await localPathStat(texPath);
    if (!resolvedPdf && !texStat?.isFile()) return null;

    const stat = resolvedPdf ? await fs.stat(resolvedPdf.pdfPath) : texStat;
    const jobMd = await readArchiveFile(jobMdPath, 'utf8').catch(() => '');
    const jobDescription = extractJdFromJobMd(jobMd);
    const revisions = await this.listRevisions(folderSlug);

    const activeVersion =
      meta?.activeVersion || (revisions.length > 0 ? revisions[revisions.length - 1].version : 1);

    return {
      jobId: meta?.jobId || folderSlug,
      createdAt: meta?.createdAt || stat.mtime.toISOString(),
      updatedAt: meta?.updatedAt || meta?.createdAt || stat.mtime.toISOString(),
      agentId: meta?.agentId || 'antigravity',
      agentLabel: meta?.agentLabel || 'Antigravity CLI (agy)',
      model: meta?.model || 'default',
      masterUsed: meta?.masterUsed || 'resume.tex',
      companyName: meta?.companyName || folderSlug.split('-')[0] || folderSlug,
      jobTitle: meta?.jobTitle || folderSlug.split('-').slice(1).join(' ') || 'Role',
      sourceUrl: safeHttpUrl(meta?.sourceUrl) || extractSourceUrlFromJobMd(jobMd),
      folderSlug,
      hasPdf: Boolean(resolvedPdf),
      hasTex: Boolean(texStat?.isFile()),
      pdfFilename: resolvedPdf?.pdfFilename || archivePdfFilename(meta?.pdfFilename, `resume-${folderSlug}.pdf`),
      wslDir: targetDir,
      texPath,
      jobMdPath,
      pdfPath: resolvedPdf?.pdfPath || null,
      pdfSizeBytes: resolvedPdf ? stat.size : null,
      pageCount: resolvedPdf ? meta?.pageCount ?? 1 : null,
      isOnePage: Boolean(resolvedPdf) && (meta?.pageCount ?? 1) === 1,
      overfullHboxCount: meta?.overfullHboxCount ?? 0,
      matchedKeywords: meta?.matchedKeywords || [],
      missingKeywords: meta?.missingKeywords || [],
      changeSummary: meta?.changeSummary || [],
      editOutcomes: meta?.editOutcomes || [],
      experience: meta?.experience || null,
      activeVersion,
      revisions,
      jobDescription,
      downloadUrl: resolvedPdf ? `/api/tailored/${folderSlug}/pdf` : null,
      tailoredDownloadUrl: resolvedPdf ? `/api/tailored/${folderSlug}/pdf` : null,
    };
  }

  async saveManualRevision({ folderSlug, masterFilename, base, rendered, checkExperience }) {
    const targetDir = await resolveLocalDraftDirectory(this.config.resumeRepoDir, folderSlug);
    const texPath = path.join(targetDir, 'resume.tex');
    const metadataPath = path.join(targetDir, 'metadata.json');
    const existingMeta = await readArchiveMetadata(metadataPath);
    const original = await this.getTailoredDetails(folderSlug);
    if (!original || original.activeVersion !== base.version) throw revisionConflict();
    const checkBase = async () => {
      await checkExperience();
      const [tex, metadata] = await Promise.all([
        readArchiveFile(texPath).catch(() => null), readArchiveMetadata(metadataPath),
      ]);
      if (!tex?.equals(base.bytes) || metadata?.activeVersion !== existingMeta?.activeVersion) throw revisionConflict();
    };
    await checkBase();

    const pdfFilename = original.pdfFilename;
    const pdfPath = path.join(targetDir, pdfFilename);
    const standardPdfPath = path.join(targetDir, 'resume.pdf');
    await assertArchiveFiles(targetDir, ['metadata.json', 'resume.tex', 'resume.pdf', pdfFilename]);
    await preserveLegacyOwnership(this.config, folderSlug);

    let baseline;
    let snapshot;
    try {
      if (!original.revisions.some(({ version }) => version === base.version)) {
        baseline = await this.#saveRevisionSnapshot({
          folderSlug, texContent: base.bytes, pdfPath: original.pdfPath, minimumVersion: base.version,
          meta: { ...original, mode: 'baseline', feedback: 'Baseline draft' },
        });
      }

      const { pdf, latex, logSummary, experience } = rendered;
      const updatedAt = new Date().toISOString();
      const changeSummary = ['Edited LaTeX in the Resume Viewer.'];
      if (experience) changeSummary.push('Used a confirmed bullet from your experience library.');
      const revisionMeta = {
        createdAt: updatedAt, mode: 'manual', pageCount: logSummary.pageCount,
        overfullHboxCount: logSummary.overfullHbox?.length || 0,
        pdfFilename, changeSummary, experience, sourceUrl: original.sourceUrl,
      };
      snapshot = await this.#saveRevisionSnapshot({
        folderSlug, texContent: latex, pdfBytes: pdf, minimumVersion: base.version + 1, meta: revisionMeta,
      });
      const result = {
        ...existingMeta, ...original,
        intent: 'edit', reply: '', updatedAt, masterUsed: masterFilename,
        texPath, pdfPath, standardPdfPath, pdfSizeBytes: pdf.length,
        hasPdf: true, hasTex: true, pageCount: revisionMeta.pageCount, isOnePage: true,
        overfullHboxCount: revisionMeta.overfullHboxCount, maxOverfullHboxPt: logSummary.maxOverfullHboxPt || 0,
        overfullVboxCount: logSummary.overfullVbox?.length || 0, repairAttempts: 0, repairNotes: [],
        matchedKeywords: [], missingKeywords: [], impactGaps: [], editOutcomes: [], changeSummary, experience,
        activeVersion: snapshot.version, revisions: snapshot.revisions,
      };
      const files = new Map([
        [texPath, { text: latex }],
        [standardPdfPath, { data: pdf }],
        [pdfPath, { data: pdf }],
        [metadataPath, { text: JSON.stringify(result, null, 2) + '\n' }],
      ]);
      await publishArchiveFiles(files, checkBase);
      return result;
    } catch (error) {
      await snapshot?.rollback();
      await baseline?.rollback();
      throw error;
    }
  }

  async getHealth({ forceRefresh = false } = {}) {
    const [latex, agents] = await Promise.all([
      checkLatexToolchain(this.env),
      this.registry.checkAllStatuses({ forceRefresh }),
    ]);
    const masters = listMasterResumes(this.config.resumeRepoDir);
    const hasSkillDoc = await fs
      .access(path.join(this.config.resumeRepoDir, 'SKILL.md'))
      .then(() => true)
      .catch(() => false);

    return {
      status: 'ok',
      platform: process.platform,
      isWsl:
        Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) ||
        (process.platform === 'linux' && fsSync.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')),
      host: this.config.host,
      port: this.config.port,
      resumeRepoDir: this.config.resumeRepoDir,
      resumeConfigured: Boolean(this.config.resumeConfigured),
      resumeSource: this.config.resumeSource || null,
      hasSkillDoc,
      masters,
      latex,
      agents,
      defaultAgent: agents[0]?.id || 'antigravity',
    };
  }

  async warmup() {
    // Private resume turns use one-shot CLI processes in an isolated cwd.
    return { ok: false };
  }

  async reconnect() {
    this.registry.resetAll?.();
    return this.getHealth({ forceRefresh: true });
  }

  #resolveOutputLatex(baseTex, payload, { privacy, evidenceTex, jobDescription, companyName, preserveJobEvidence, userEvidence, emit, jobId }) {
    const { latex, skippedIds, changes } = applyResumeEdits({
      baseTex,
      projectedTex: privacy.projectLatex(baseTex),
      payload,
      evidenceTex,
      jobDescription,
      companyName,
      preserveJobEvidence,
      userEvidence,
      restorePrivateText: privacy.restoreText,
    });
    const summary = changes.length ? changes : ['The editable text is unchanged.'];
    if (skippedIds.length) {
      const text = 'Kept the original wording where proposed edits could not be verified.';
      if (!changes.length) summary.pop();
      summary.push(text);
      emit('agent', { jobId, kind: 'status', text });
    }
    payload.changeSummary = summary;
    if (payload.reply) payload.reply = summary.join(' ');
    if (Array.isArray(payload.fixNotes)) payload.fixNotes = summary;

    assertValidLatexSkeleton(latex);
    return latex;
  }

  #extractApiConfig(input = {}) {
    return {
      provider: input.apiProvider || '',
      apiKey: input.apiKey || '',
      baseUrl: input.apiBaseUrl || '',
    };
  }

  async #invokeAgent({
    agent,
    sessionKey = '',
    prompt,
    fallbackSchema,
    schemaOverride,
    model = '',
    effort = '',
    apiConfig = {},
    signal,
    emit,
    jobId,
  }) {
    const onEvent = (ev) => emit('agent', { jobId, ...ev });
    const unified = typeof agent.runUnifiedTurn === 'function';
    if (unified && (agent.id === 'api' || typeof agent.runStructuredPrompt !== 'function')) {
      return agent.runUnifiedTurn({
        sessionKey,
        prompt,
        schema: schemaOverride || UNIFIED_OUTPUT_SCHEMA,
        model,
        effort,
        apiConfig,
        signal,
        onEvent,
      });
    }
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-agent-'));
    try {
      return await agent.runStructuredPrompt({
        prompt,
        schema: schemaOverride || (unified ? UNIFIED_OUTPUT_SCHEMA : fallbackSchema),
        model,
        effort,
        apiConfig,
        cwd,
        privateResume: true,
        signal,
        onEvent,
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async listHistory(limit = 20) {
    const tailoredRoot = path.resolve(this.config.resumeRepoDir, 'tailored');
    let entries;
    try {
      if (!(await localPathStat(tailoredRoot))?.isDirectory()) return [];
      entries = await fs.readdir(tailoredRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const resolved = await this.resolveHistoryPdf(entry.name).catch(() => null);
      if (!resolved) continue;
      const { pdfPath, pdfFilename } = resolved;
      const dir = path.dirname(pdfPath);
      try {
        const meta = await readArchiveMetadata(path.join(dir, 'metadata.json'));
        const stat = await fs.stat(pdfPath);
        items.push({
          companyName: entry.name.split('-')[0] || entry.name,
          jobTitle: entry.name.split('-').slice(1).join(' ') || 'Resume',
          pageCount: 1,
          ...meta,
          folderSlug: entry.name,
          pdfFilename,
          pdfPath,
          wslDir: dir,
          texPath: path.join(dir, 'resume.tex'),
          jobMdPath: path.join(dir, 'job.md'),
          pdfSizeBytes: stat.size,
          updatedAt: meta?.updatedAt || meta?.createdAt || stat.mtime.toISOString(),
        });
      } catch {
        // A draft may have been moved since we listed the archive.
      }
    }

    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return items.slice(0, limit);
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  async resolveHistoryPdf(folderSlug) {
    const targetDir = await resolveLocalDraftDirectory(this.config.resumeRepoDir, folderSlug).catch(() => null);
    if (!targetDir) return null;
    const meta = await readArchiveMetadata(path.join(targetDir, 'metadata.json'));
    const pdfFilename = archivePdfFilename(meta?.pdfFilename, `resume-${folderSlug}.pdf`);
    for (const filename of new Set([pdfFilename, 'resume.pdf'])) {
      const pdfPath = path.join(targetDir, filename);
      if ((await localPathStat(pdfPath))?.isFile()) return { pdfPath, pdfFilename };
    }
    return null;
  }

  async #confirmedExperiences(masterPath, { emit, jobId }) {
    try {
      return await this.experienceLibrary.confirmed(masterPath);
    } catch (error) {
      if (!(error instanceof ExperienceLibraryError)) throw error;
      emit('agent', { jobId, kind: 'status', text: 'Could not read the experience library. Continued with the regular draft.' });
      return [];
    }
  }

  async #compileWithAutoRepair(options) {
    const { targetDir, texPath } = options;
    return this.#withCompiledDraft(options, async (result, buildTexPath) => {
      const pdfPath = path.join(targetDir, 'resume.pdf');
      const logPath = path.join(targetDir, 'resume.log');
      await fs.rename(buildTexPath, texPath);
      await fs.rename(result.compileResult.pdfPath, pdfPath);
      await fs.rename(result.compileResult.logPath, logPath).catch(() => {});
      return { ...result, compileResult: { ...result.compileResult, pdfPath, logPath } };
    });
  }

  async #withCompiledDraft(options, publish) {
    const { targetDir, experience } = options;
    // Compile alongside the archive so relative LaTeX assets still resolve, but
    // leave the current draft in place until its replacement compiles.
    const buildName = `resume-build-${crypto.randomBytes(8).toString('hex')}`;
    const texFilename = `${buildName}.tex`;
    const buildTexPath = path.join(targetDir, texFilename);
    try {
      const result = await this.#compileDraft(options, texFilename, buildTexPath);
      let finalTexPath = buildTexPath;
      if (experience && this.experienceLibrary) {
        const { masterPath, previous, protectedSlotIds } = experience;
        const entries = await this.#confirmedExperiences(masterPath, options);
        const overlay = overlayExperience({
          entries, masterLatex: options.masterLatex, companyName: options.companyName, jobDescription: options.jobDescription,
          latex: result.tailoredLatex, previous, protectedSlotIds,
        });
        if (overlay) {
          const candidateFilename = `${buildName}.experience.tex`;
          const candidatePath = path.join(targetDir, candidateFilename);
          await fs.writeFile(candidatePath, overlay.latex + '\n', { encoding: 'utf8', mode: 0o600 });
          const candidate = await compileLatex({ workDir: targetDir, texFilename: candidateFilename, env: this.env, signal: options.signal });
          const latest = await this.#confirmedExperiences(masterPath, options);
          const saved = entries.find((entry) => entry.id === overlay.usage.id);
          const stillConfirmed = latest.some((entry) => matchesSavedExperience(entry, saved));
          if (stillConfirmed && candidate.ok && candidate.logSummary.isOnePage && !candidate.logSummary.hasSevereOverfull) {
            finalTexPath = candidatePath;
            result.tailoredLatex = overlay.latex;
            result.compileResult = candidate;
            result.experience = experienceProvenance(overlay.usage);
            result.appliedExperience = saved;
          }
        }
      }
      options.signal?.throwIfAborted();
      return await publish(result, finalTexPath);
    } finally {
      const files = await fs.readdir(targetDir).catch(() => []);
      await Promise.all(files.filter((name) => name.startsWith(`${buildName}.`))
        .map((name) => fs.rm(path.join(targetDir, name), { force: true }).catch(() => {})));
    }
  }

  async #compileDraft({
    jobId,
    targetDir,
    tailoredLatex,
    masterLatex,
    jobDescription,
    companyName,
    userEvidence,
    privacy,
    allowRepair = true,
    agent,
    sessionKey = '',
    model,
    effort,
    apiConfig = {},
    signal,
    emit,
  }, texFilename, texPath) {
    let currentTex = tailoredLatex;
    await fs.writeFile(texPath, currentTex + '\n', 'utf8');

    let compileResult = await compileLatex({
      workDir: targetDir,
      texFilename,
      env: this.env,
      signal,
    });

    const repairNotes = [];
    let attempts = 0;

    while (
      allowRepair && attempts < this.config.maxRepairAttempts &&
      (!compileResult.ok || !compileResult.logSummary.isOnePage || compileResult.logSummary.hasSevereOverfull)
    ) {
      attempts += 1;
      const reasonParts = [];
      if (!compileResult.ok) reasonParts.push('LaTeX compile error');
      if (compileResult.logSummary.pageCount && compileResult.logSummary.pageCount !== 1) {
        reasonParts.push(`${compileResult.logSummary.pageCount} pages (must be 1)`);
      }
      if (compileResult.logSummary.hasSevereOverfull) {
        reasonParts.push(`Overfull hbox ${compileResult.logSummary.maxOverfullHboxPt}pt`);
      }

      emit('stage', {
        jobId,
        step: 'repair',
        progress: 65 + attempts * 12,
        message: `Auto-fixing layout/LaTeX (${reasonParts.join(', ')}) — pass ${attempts}/${this.config.maxRepairAttempts}...`,
      });

      const currentSlots = extractLatexSlots(currentTex).slots;
      const isSeeded = Boolean(
        agent.isSessionSeeded?.(sessionKey, { model: model || '', effort: effort || '', apiConfig }),
      );
      const repairPrompt = buildRepairPrompt({
        privacy,
        masterLatex,
        previousLatex: currentTex,
        slots: currentSlots,
        compileResult,
        companyName,
        jobDescription,
        preserveSlots: true,
        sessionSeeded: isSeeded,
        unified: typeof agent.runUnifiedTurn === 'function',
      });

      const repairResult = await this.#invokeAgent({
        agent,
        sessionKey,
        prompt: repairPrompt,
        fallbackSchema: REPAIR_OUTPUT_SCHEMA,
        model: model || '',
        effort: effort || '',
        apiConfig,
        signal,
        emit,
        jobId,
      });

      currentTex = this.#resolveOutputLatex(currentTex, repairResult.data, {
        privacy,
        evidenceTex: masterLatex,
        jobDescription,
        companyName,
        preserveJobEvidence: true,
        userEvidence,
        emit,
        jobId,
      });
      if (Array.isArray(repairResult.data?.fixNotes)) {
        repairNotes.push(...repairResult.data.fixNotes);
      } else if (repairResult.data?.reply) {
        repairNotes.push(repairResult.data.reply);
      }

      await fs.writeFile(texPath, currentTex + '\n', 'utf8');
      compileResult = await compileLatex({
        workDir: targetDir,
        texFilename,
        env: this.env,
        signal,
      });
    }

    if (!compileResult.ok) {
      const errorDetail =
        compileResult.logSummary.errors[0] ||
        compileResult.stdoutTail.slice(-600) ||
        'Unknown LaTeX error';
      throw new Error(`LaTeX compilation failed after ${attempts} repair attempt(s): ${errorDetail}`);
    }
    if (!compileResult.logSummary.isOnePage) {
      throw resumePageOverflow(compileResult.logSummary);
    }

    return { tailoredLatex: currentTex, compileResult, attempts, repairNotes };
  }

  /**
   * Run the full initial tailoring pipeline and emit progress events to `emit(eventName, payload)`.
   */
  async runTailorJob(input, { signal, emit = () => {} } = {}) {
    const jobId = crypto.randomUUID();
    const startedAt = new Date().toISOString();

    const jobDescription = String(input.jobDescription || '').trim();
    if (jobDescription.length < 30) {
      throw new Error('Job description is too short (at least 30 characters required).');
    }

    const agentId = input.agentId || 'antigravity';
    const agent = this.registry.get(agentId);
    if (!agent) {
      throw new Error(`Unknown local AI agent "${agentId}".`);
    }

    const resumeRepoDir = this.config.resumeRepoDir;
    const availableMasters = listMasterResumes(resumeRepoDir);
    if (availableMasters.length === 0) {
      throw new Error(`No master .tex resumes found in ${resumeRepoDir}.`);
    }

    const masterFilename = selectMasterResume({
      requestedMaster: input.masterResume || this.config.resumeMasterFilename || 'auto',
      jobTitle: input.jobTitle || '',
      jobDescription,
      availableMasters,
    });

    const masterPath = path.join(resumeRepoDir, masterFilename);
    emit('stage', {
      jobId,
      step: 'prepare',
      progress: 10,
      message: `Loaded master resume ${masterFilename}`,
    });

    const [masterLatex, skillDoc] = await Promise.all([
      fs.readFile(masterPath, 'utf8').then((tex) => unwrapExperience(tex).latex),
      fs.readFile(path.join(resumeRepoDir, 'SKILL.md'), 'utf8').catch(() => ''),
    ]);

    const masterSlots = extractLatexSlots(masterLatex).slots;
    const privacy = createResumePrivacy(masterLatex);
    const authorizedEdit = applyAuthorizedResumeEdit(masterLatex, input.userPrompt);
    const sessionKey = jobId;
    const polishPasses = input.fastMode === false ? 2 : 1;
    const prompt = buildTailorPrompt({
      privacy,
      skillDoc,
      masterFilename,
      masterLatex,
      slots: masterSlots,
      jobDescription,
      companyHint: input.companyName || '',
      jobTitleHint: input.jobTitle || '',
      companyManual: Boolean(input.companyManual),
      jobTitleManual: Boolean(input.jobTitleManual),
      pageTitle: input.pageTitle || '',
      sourceUrl: input.sourceUrl || '',
      userPrompt: input.userPrompt || '',
      polishPasses,
      unified: typeof agent.runUnifiedTurn === 'function',
    });

    emit('stage', {
      jobId,
      step: 'agent',
      progress: 25,
      message: `Tailoring resume with ${agent.label} (${polishPasses}-pass writing rubric)...`,
    });

    const apiConfig = this.#extractApiConfig(input);
    const agentResult = authorizedEdit ? localEditResult(authorizedEdit, 'generate') : await this.#invokeAgent({
      agent,
      sessionKey,
      prompt,
      fallbackSchema: TAILOR_OUTPUT_SCHEMA,
      model: input.model || '',
      effort: input.effort || '',
      apiConfig,
      signal,
      emit,
      jobId,
    });

    const payload = agentResult.data || {};
    // Prefer AI-extracted canonical company & job title from the JD unless the user explicitly typed overrides
    const companyName = String(
      (input.companyManual && input.companyName) ||
        payload.companyName ||
        input.companyName ||
        'Company',
    ).trim();
    const jobTitle = String(
      (input.jobTitleManual && input.jobTitle) ||
        payload.jobTitle ||
        input.jobTitle ||
        'Role',
    ).trim();
    let tailoredLatex = authorizedEdit?.latex || this.#resolveOutputLatex(masterLatex, payload, {
      privacy, evidenceTex: masterLatex, jobDescription, companyName, preserveJobEvidence: true, userEvidence: input.userPrompt, emit, jobId,
    });

    const names = buildOutputNames(companyName, jobTitle);
    const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, names.folderSlug);
    await assertArchiveFiles(targetDir, ['metadata.json', 'job.md', 'resume.tex', 'resume.pdf', names.pdfFilename]);
    await preserveLegacyOwnership(this.config, names.folderSlug);
    await fs.mkdir(targetDir, { recursive: true });

    const jobMdPath = path.join(targetDir, 'job.md');
    const texPath = path.join(targetDir, 'resume.tex');
    const namedPdfPath = path.join(targetDir, names.pdfFilename);

    const jobMd = buildJobMarkdown({
      companyName,
      jobTitle,
      sourceUrl: input.sourceUrl || '',
      extractedKeywords: payload.extractedKeywords,
      matchedKeywords: payload.matchedKeywords,
      missingKeywords: payload.missingKeywords,
      jobDescription,
    });
    emit('stage', {
      jobId,
      step: 'compile',
      progress: 65,
      message: `Compiling LaTeX (${names.folderSlug}/resume.tex)...`,
    });

    const compiled = await this.#compileWithAutoRepair({
      jobId,
      targetDir,
      texPath,
      tailoredLatex,
      masterLatex,
      companyName,
      jobDescription,
      userEvidence: input.userPrompt,
      privacy,
      allowRepair: !authorizedEdit,
      experience: null,
      agent,
      sessionKey,
      model: input.model || '',
      effort: input.effort || '',
      apiConfig,
      signal,
      emit,
    });

    tailoredLatex = compiled.tailoredLatex;
    const { compileResult, attempts, repairNotes, experience = null } = compiled;
    noteExperience(payload, experience);

    if (compileResult.pdfPath !== namedPdfPath) await fs.copyFile(compileResult.pdfPath, namedPdfPath);
    await fs.writeFile(jobMdPath, jobMd, 'utf8');

    const completedAt = new Date().toISOString();
    const snapshot = await this.#saveRevisionSnapshot({
      folderSlug: names.folderSlug,
      texContent: tailoredLatex + '\n',
      pdfPath: namedPdfPath,
      meta: {
        createdAt: completedAt,
        feedback: String(input.userPrompt || '').trim(),
        mode: 'initial',
        pageCount: compileResult.logSummary.pageCount,
        overfullHboxCount: compileResult.logSummary.overfullHbox.length,
        pdfFilename: names.pdfFilename,
        matchedKeywords: payload.matchedKeywords,
        missingKeywords: payload.missingKeywords,
        changeSummary: payload.changeSummary,
        experience,
        impactGaps: Array.isArray(payload.impactGaps) ? payload.impactGaps : [],
        sourceUrl: input.sourceUrl || '',
      },
    });

    const resultRecord = {
      jobId,
      createdAt: completedAt,
      updatedAt: completedAt,
      startedAt,
      agentId: agent.id,
      agentLabel: agent.label,
      model: input.model || 'default',
      masterUsed: masterFilename,
      companyName,
      jobTitle,
      sourceUrl: input.sourceUrl || '',
      folderSlug: names.folderSlug,
      pdfFilename: names.pdfFilename,
      wslDir: targetDir,
      texPath,
      jobMdPath,
      pdfPath: namedPdfPath,
      standardPdfPath: compileResult.pdfPath,
      pdfSizeBytes: compileResult.pdfSizeBytes,
      pageCount: compileResult.logSummary.pageCount,
      isOnePage: compileResult.logSummary.isOnePage,
      overfullHboxCount: compileResult.logSummary.overfullHbox.length,
      maxOverfullHboxPt: compileResult.logSummary.maxOverfullHboxPt,
      overfullVboxCount: compileResult.logSummary.overfullVbox.length,
      repairAttempts: attempts,
      repairNotes,
      matchedKeywords: Array.isArray(payload.matchedKeywords) ? payload.matchedKeywords : [],
      missingKeywords: Array.isArray(payload.missingKeywords) ? payload.missingKeywords : [],
      changeSummary: Array.isArray(payload.changeSummary) ? payload.changeSummary : [],
      experience,
      impactGaps: Array.isArray(payload.impactGaps) ? payload.impactGaps : [],
      usage: agentResult.usage || null,
      activeVersion: snapshot.version,
      revisions: snapshot.revisions,
      downloadUrl: `/api/jobs/${jobId}/pdf`,
      tailoredDownloadUrl: `/api/tailored/${names.folderSlug}/pdf`,
    };

    await fs.writeFile(
      path.join(targetDir, 'metadata.json'),
      JSON.stringify(resultRecord, null, 2) + '\n',
      'utf8',
    );

    this.jobs.set(jobId, resultRecord);

    emit('stage', {
      jobId,
      step: 'done',
      progress: 100,
      message: `Ready: ${names.pdfFilename} (v${snapshot.version}, ${resultRecord.pageCount ?? '?'} page)`,
    });
    emit('done', resultRecord);

    return resultRecord;
  }

  /**
   * Regenerate an existing tailored resume from review feedback (either iterating on the
   * current draft or rebuilding fresh from the master .tex) while preserving revision history.
   */
  async runRegenerateJob(input, { signal, emit = () => {} } = {}) {
    const jobId = crypto.randomUUID();
    const startedAt = new Date().toISOString();

    const folderSlug = String(input.folderSlug || '').trim();
    if (!folderSlug) {
      throw new Error('folderSlug is required to regenerate a draft.');
    }

    const feedback = String(input.feedback || '').trim();
    if (feedback.length < 3) {
      throw new Error('Please enter feedback describing what you want changed.');
    }

    const mode = input.mode === 'fresh' ? 'fresh' : 'iterate';
    const agentId = input.agentId || 'antigravity';
    const agent = this.registry.get(agentId);
    if (!agent) {
      throw new Error(`Unknown local AI agent "${agentId}".`);
    }

    const resumeRepoDir = this.config.resumeRepoDir;
    const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, folderSlug);
    const texPath = path.join(targetDir, 'resume.tex');
    const jobMdPath = path.join(targetDir, 'job.md');
    const metaPath = path.join(targetDir, 'metadata.json');

    const existingMeta = await readArchiveMetadata(metaPath) || {};
    const currentDraft = await readArchiveFile(texPath, 'utf8');
    const previousExperience = unwrapExperience(currentDraft);
    const { latex: currentLatex } = previousExperience;
    const jobMd = await readArchiveFile(jobMdPath, 'utf8').catch(() => '');
    const jobDescription = String(input.jobDescription || '').trim() || extractJdFromJobMd(jobMd);

    const availableMasters = listMasterResumes(resumeRepoDir);
    const masterFilename = selectMasterResume({
      requestedMaster: input.masterResume || existingMeta.masterUsed || this.config.resumeMasterFilename || 'auto',
      jobTitle: existingMeta.jobTitle || '',
      jobDescription,
      availableMasters,
    });

    const masterPath = path.join(resumeRepoDir, masterFilename);
    const [masterLatex, skillDoc] = await Promise.all([
      fs.readFile(masterPath, 'utf8').then((tex) => unwrapExperience(tex).latex),
      fs.readFile(path.join(resumeRepoDir, 'SKILL.md'), 'utf8').catch(() => ''),
    ]);

    const companyName = String(existingMeta.companyName || folderSlug.split('-')[0] || 'Company').trim();
    const jobTitle = String(existingMeta.jobTitle || folderSlug.split('-').slice(1).join(' ') || 'Role').trim();
    const pdfFilename = archivePdfFilename(existingMeta.pdfFilename, `resume-${folderSlug}.pdf`);
    const namedPdfPath = path.join(targetDir, pdfFilename);
    await assertArchiveFiles(targetDir, ['metadata.json', 'resume.tex', 'resume.pdf', pdfFilename]);
    await preserveLegacyOwnership(this.config, folderSlug);

    emit('stage', {
      jobId,
      step: 'prepare',
      progress: 12,
      message:
        mode === 'iterate'
          ? `Loaded current draft (${folderSlug}/resume.tex) + ground-truth ${masterFilename}`
          : `Regenerating fresh from ${masterFilename} with your feedback`,
    });

    const sessionKey = jobId;
    const polishPasses = input.fastMode === false ? 2 : 1;
    const baseTex = mode === 'iterate' ? currentLatex : masterLatex;
    const activeSlots = extractLatexSlots(baseTex).slots;
    const privacy = createResumePrivacy(masterLatex, currentLatex);
    const authorizedEdit = applyAuthorizedResumeEdit(baseTex, feedback);
    const prompt =
      mode === 'iterate'
        ? buildFeedbackPrompt({
            privacy,
            skillDoc,
            masterFilename,
            masterLatex,
            currentLatex,
            slots: activeSlots,
            jobDescription,
            companyName,
            jobTitle,
            feedback,
            polishPasses,
          })
        : buildTailorPrompt({
            privacy,
            skillDoc,
            masterFilename,
            masterLatex,
            slots: activeSlots,
            jobDescription,
            companyHint: companyName,
            jobTitleHint: jobTitle,
            sourceUrl: existingMeta.sourceUrl || '',
            userPrompt: feedback,
            polishPasses,
            unified: typeof agent.runUnifiedTurn === 'function',
          });

    emit('stage', {
      jobId,
      step: 'agent',
      progress: 30,
      message: `Applying feedback with ${agent.label}...`,
    });

    const apiConfig = this.#extractApiConfig(input);
    const agentResult = authorizedEdit ? localEditResult(authorizedEdit, 'edit') : await this.#invokeAgent({
      agent,
      sessionKey,
      prompt,
      fallbackSchema: mode === 'iterate' ? FEEDBACK_OUTPUT_SCHEMA : TAILOR_OUTPUT_SCHEMA,
      model: input.model || '',
      effort: input.effort || '',
      apiConfig,
      signal,
      emit,
      jobId,
    });

    const payload = agentResult.data || {};
    if (mode === 'iterate' && !authorizedEdit && payload.intent === 'qa') {
      const refusal = { jobId, intent: 'qa', reply: 'I kept the draft as it is. Ask for changes to the wording of an existing summary, bullet, or skills entry.' };
      emit('stage', { jobId, step: 'done', progress: 100, message: 'Draft unchanged' });
      emit('chat', refusal);
      return refusal;
    }
    let tailoredLatex = authorizedEdit?.latex || this.#resolveOutputLatex(baseTex, payload, {
      privacy, evidenceTex: masterLatex, jobDescription, companyName, preserveJobEvidence: mode === 'fresh', userEvidence: feedback, emit, jobId,
    });

    // Keep a restorable copy when updating a draft created before versioning.
    if ((await this.listRevisions(folderSlug)).length === 0) {
      const existingPdf = await this.resolveHistoryPdf(folderSlug);
      if (existingPdf) {
        await this.#saveRevisionSnapshot({
          folderSlug,
          texContent: currentDraft,
          pdfPath: existingPdf.pdfPath,
          meta: {
            createdAt: existingMeta.createdAt || startedAt,
            feedback: 'Baseline draft',
            mode: 'baseline',
            pageCount: existingMeta.pageCount ?? 1,
            overfullHboxCount: existingMeta.overfullHboxCount ?? 0,
            pdfFilename,
            matchedKeywords: existingMeta.matchedKeywords || [],
            missingKeywords: existingMeta.missingKeywords || [],
            changeSummary: existingMeta.changeSummary || [],
            experience: experienceProvenance(previousExperience.usage),
            sourceUrl: existingMeta.sourceUrl || '',
          },
        });
      }
    }

    emit('stage', {
      jobId,
      step: 'compile',
      progress: 65,
      message: `Compiling updated LaTeX (${folderSlug}/resume.tex)...`,
    });

    const compiled = await this.#compileWithAutoRepair({
      jobId,
      targetDir,
      texPath,
      tailoredLatex,
      masterLatex,
      companyName,
      jobDescription,
      userEvidence: feedback,
      privacy,
      allowRepair: !authorizedEdit,
      experience: null,
      agent,
      sessionKey,
      model: input.model || '',
      effort: input.effort || '',
      apiConfig,
      signal,
      emit,
    });

    tailoredLatex = compiled.tailoredLatex;
    const { compileResult, attempts, repairNotes, experience = null } = compiled;
    noteExperience(payload, experience);

    if (compileResult.pdfPath !== namedPdfPath) await fs.copyFile(compileResult.pdfPath, namedPdfPath);

    const completedAt = new Date().toISOString();
    const snapshot = await this.#saveRevisionSnapshot({
      folderSlug,
      texContent: tailoredLatex + '\n',
      pdfPath: namedPdfPath,
      meta: {
        createdAt: completedAt,
        feedback,
        mode,
        pageCount: compileResult.logSummary.pageCount,
        overfullHboxCount: compileResult.logSummary.overfullHbox.length,
        pdfFilename,
        matchedKeywords: payload.matchedKeywords || existingMeta.matchedKeywords || [],
        missingKeywords: payload.missingKeywords || existingMeta.missingKeywords || [],
        changeSummary: payload.changeSummary || [],
        experience,
        impactGaps: Array.isArray(payload.impactGaps) ? payload.impactGaps : existingMeta.impactGaps || [],
        sourceUrl: existingMeta.sourceUrl || '',
      },
    });

    const resultRecord = {
      ...existingMeta,
      jobId,
      createdAt: existingMeta.createdAt || completedAt,
      updatedAt: completedAt,
      startedAt,
      agentId: agent.id,
      agentLabel: agent.label,
      model: input.model || existingMeta.model || 'default',
      masterUsed: masterFilename,
      companyName,
      jobTitle,
      sourceUrl: existingMeta.sourceUrl || '',
      folderSlug,
      pdfFilename,
      wslDir: targetDir,
      texPath,
      jobMdPath,
      pdfPath: namedPdfPath,
      standardPdfPath: compileResult.pdfPath,
      pdfSizeBytes: compileResult.pdfSizeBytes,
      pageCount: compileResult.logSummary.pageCount,
      isOnePage: compileResult.logSummary.isOnePage,
      overfullHboxCount: compileResult.logSummary.overfullHbox.length,
      maxOverfullHboxPt: compileResult.logSummary.maxOverfullHboxPt,
      overfullVboxCount: compileResult.logSummary.overfullVbox.length,
      repairAttempts: attempts,
      repairNotes,
      experience,
      lastFeedback: feedback,
      matchedKeywords: Array.isArray(payload.matchedKeywords)
        ? payload.matchedKeywords
        : existingMeta.matchedKeywords || [],
      missingKeywords: Array.isArray(payload.missingKeywords)
        ? payload.missingKeywords
        : existingMeta.missingKeywords || [],
      changeSummary: Array.isArray(payload.changeSummary) ? payload.changeSummary : [],
      impactGaps: Array.isArray(payload.impactGaps)
        ? payload.impactGaps
        : existingMeta.impactGaps || [],
      usage: agentResult.usage || null,
      activeVersion: snapshot.version,
      revisions: snapshot.revisions,
      downloadUrl: `/api/jobs/${jobId}/pdf`,
      tailoredDownloadUrl: `/api/tailored/${folderSlug}/pdf`,
    };

    await fs.writeFile(metaPath, JSON.stringify(resultRecord, null, 2) + '\n', 'utf8');
    this.jobs.set(jobId, resultRecord);

    emit('stage', {
      jobId,
      step: 'done',
      progress: 100,
      message: `Updated to v${snapshot.version}: ${pdfFilename} (${resultRecord.pageCount ?? '?'} page)`,
    });
    emit('done', resultRecord);

    return resultRecord;
  }

  /**
   * Unified conversational turn: Antigravity classifies the user message as either
   * Q&A (`qa`) or resume modification/generation (`edit` / `generate`).
   * - `qa`: replies immediately with no LaTeX build or file writes.
   * - `edit` / `generate`: writes LaTeX, compiles 1-page PDF with auto-repair, snapshots revision, emits `done`.
   */
  async runChatTurn(input, { signal, emit = () => {} } = {}) {
    const jobId = crypto.randomUUID();
    const startedAt = new Date().toISOString();

    const userMessage = String(input.message || '').trim();
    if (!userMessage) {
      throw new Error('Please type a message.');
    }

    const agentId = input.agentId || 'antigravity';
    const agent = this.registry.get(agentId);
    if (!agent) {
      throw new Error(`Unknown local AI agent "${agentId}".`);
    }

    const resumeRepoDir = this.config.resumeRepoDir;
    const availableMasters = listMasterResumes(resumeRepoDir);
    if (availableMasters.length === 0) {
      throw new Error(`No master .tex resumes found in ${resumeRepoDir}.`);
    }

    const structured = input.editProtocol === 1;
    let folderSlug = String(input.folderSlug || '').trim();
    const requestedDraft = folderSlug;
    let existingMeta = {};
    let currentDraft = '';
    let existingJobMd = '';
    let hasDraft = false;

    if (folderSlug) {
      try {
        const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, folderSlug);
        currentDraft = await readArchiveFile(path.join(targetDir, 'resume.tex'), 'utf8');
        hasDraft = Boolean(currentDraft.trim());
        existingJobMd = await readArchiveFile(path.join(targetDir, 'job.md'), 'utf8').catch(() => '');
        existingMeta = await readArchiveMetadata(path.join(targetDir, 'metadata.json')) || {};
      } catch {
        hasDraft = false;
        folderSlug = '';
      }
    }
    const previousExperience = unwrapExperience(hasDraft ? currentDraft : '');
    const { latex: currentLatex } = previousExperience;

    const baseVersion = hasDraft ? existingMeta.activeVersion || (await this.listRevisions(folderSlug)).at(-1)?.version || 1 : 0;
    if (structured && (requestedDraft && !hasDraft || hasDraft && input.baseVersion !== baseVersion ||
        !hasDraft && input.baseVersion != null && input.baseVersion !== 0)) throw revisionConflict();

    const jobDescription =
      String(input.jobDescription || '').trim() || extractJdFromJobMd(existingJobMd);
    const companyHint = String(input.companyName || existingMeta.companyName || '').trim();
    const jobTitleHint = String(input.jobTitle || existingMeta.jobTitle || '').trim();
    const sourceUrl = String(input.sourceUrl || existingMeta.sourceUrl || '').trim();

    const masterFilename = selectMasterResume({
      requestedMaster: input.masterResume || existingMeta.masterUsed || this.config.resumeMasterFilename || 'auto',
      jobTitle: jobTitleHint,
      jobDescription,
      availableMasters,
    });

    const masterPath = path.join(resumeRepoDir, masterFilename);
    const [masterSource, skillDoc] = await Promise.all([
      fs.readFile(masterPath, 'utf8'),
      fs.readFile(path.join(resumeRepoDir, 'SKILL.md'), 'utf8').catch(() => ''),
    ]);
    const { latex: masterLatex } = unwrapExperience(masterSource);

    emit('stage', {
      jobId,
      step: 'agent',
      progress: 25,
      message: `Thinking with ${agent.label}…`,
    });

    const sessionKey = jobId;
    const baseTexForSlots = hasDraft ? currentLatex : masterLatex;
    const activeSlots = extractLatexSlots(baseTexForSlots).slots;
    const privacy = createResumePrivacy(masterLatex, currentLatex);
    const authorizedEdit = applyAuthorizedResumeEdit(baseTexForSlots, userMessage);
    const scopeFields = {
      workspace: resumeRepoDir, master: masterFilename, sourceUrl, jobDescription, sessionKey: input.sessionKey,
    };
    const evidenceScope = structured ? chatEvidenceScope({ ...scopeFields, folderSlug }) : null;
    const userTurns = structured ? rememberChatMessage(this.registry, evidenceScope, { messageId: input.messageId, text: userMessage }) : [];
    const prepared = structured && !authorizedEdit ? prepareStructuredEdit({
      tex: baseTexForSlots, masterTex: masterLatex, revisionId: baseVersion, userTurns, privacy,
    }) : null;
    const apiConfig = this.#extractApiConfig(input);
    const sessionSeeded = Boolean(
      agent.isSessionSeeded?.(sessionKey, { model: input.model || '', effort: input.effort || '', apiConfig }),
    );
    const polishPasses = input.fastMode === false ? 2 : 1;

    const structuredPromptOptions = prepared && {
      context: prepared.context, privacy, skillDoc, masterFilename, masterLatex, hasDraft, jobDescription,
      companyName: companyHint, jobTitle: jobTitleHint, history: input.history,
    };
    const verbatim = prepared && requestedVerbatimWording(privacy.sanitizeText(userMessage));
    const keepSeparateBullet = /\b(?:as (?:a )?|in (?:its )?own |(?:add|create) (?:a )?)(?:separate|standalone|new) bullet\b|\b(?:own|separate|standalone) bullet\b|(?:单独|獨立|独立|单列|單列)(?:加|写|寫|列|成)?(?:一条|一條|一项|一項)?/iu.test(userMessage);
    const resolvePlan = (candidate) => resolveStructuredEdit({
      tex: baseTexForSlots, revisionId: baseVersion, prepared, payload: candidate, privacy, verbatim,
      allowRoutineRewrite: true,
    });
    const prompt = prepared ? buildStructuredChatPrompt(structuredPromptOptions) : buildChatPrompt({
      privacy,
      skillDoc,
      masterFilename,
      masterLatex,
      currentLatex,
      slots: activeSlots,
      hasDraft,
      jobDescription,
      companyName: companyHint,
      jobTitle: jobTitleHint,
      companyManual: Boolean(input.companyManual),
      jobTitleManual: Boolean(input.jobTitleManual),
      pageTitle: input.pageTitle || '',
      sourceUrl,
      history: input.history,
      userMessage,
      polishPasses,
      sessionSeeded,
    });

    const agentResult = authorizedEdit ? localEditResult(authorizedEdit, hasDraft ? 'edit' : 'generate') : await this.#invokeAgent({
      agent,
      sessionKey,
      prompt,
      fallbackSchema: CHAT_OUTPUT_SCHEMA,
      schemaOverride: prepared ? STRUCTURED_CHAT_OUTPUT_SCHEMA : undefined,
      model: input.model || '',
      effort: input.effort || '',
      apiConfig,
      signal,
      emit,
      jobId,
    });

    const payload = agentResult.data || {};
    const intent = ['qa', 'edit', 'generate'].includes(payload.intent) ? payload.intent : 'qa';
    const rawFullTex = cleanLatexString(payload.tailoredLatex || '');
    const hasSlotEdits = Array.isArray(payload.slots) && payload.slots.length > 0;

    const emitChat = (chatIntent, reply, editOutcomes, extra = {}) => {
      const result = {
        jobId,
        intent: chatIntent,
        reply,
        ...(editOutcomes?.length && { editOutcomes }),
        ...extra,
        usage: agentResult.usage || null,
      };
      emit('stage', {
        jobId,
        step: 'done',
        progress: 100,
        message: chatIntent === 'qa' ? 'Answered' : chatIntent === 'confirm' ? 'Ready to apply' : 'Review edit',
      });
      emit('chat', result);
      return result;
    };
    if (prepared && payload.intent === 'clarify') {
      const { reply, outcomes } = clarificationOutcome(payload, privacy);
      return emitChat('clarify', reply, outcomes);
    }
    if (!authorizedEdit && intent === 'qa') {
      return emitChat('qa', String(payload.reply || '').trim() || 'Done.');
    }
    if (prepared && intent === 'generate' && hasDraft &&
        !/\b(?:regenerate|start (?:over|fresh)|from (?:the |my )?master)\b|重新生成|从母版/iu.test(userMessage)) {
      return emitChat('clarify', 'Which section should I edit in the current draft? Use Regenerate Fresh to rebuild from the master.');
    }
    const buildOverflowMeta = async (plan) => {
      const workspace = await fs.realpath(resumeRepoDir).catch(() => path.resolve(resumeRepoDir));
      const basePlan = plan?.pending || plan;
      const approvedList = Array.isArray(basePlan?.approved) ? basePlan.approved : [];
      const usedTargets = new Set(approvedList.map(({ target }) => target.id));
      const shortenTargets = buildShortenTargets(prepared.document, usedTargets, privacy, 8);
      const overflowCandidates = approvedList.map((entry) => ({
        operationId: entry.operationId,
        targetId: entry.target.id,
        operation: entry.step.operation,
        target: privacy.sanitizeText([entry.target.section, [entry.target.role?.organization, entry.target.role?.title, entry.target.role?.dates].filter(Boolean).join(' · ')].filter(Boolean).join(' · ')),
        text: privacy.sanitizeText(entry.appliedText || entry.step.text),
        ...(entry.sourceQuote ? { sourceQuote: entry.sourceQuote } : {}),
        ...(entry.originalText ? { originalText: entry.originalText } : {}),
      }));
      const pendingCompany = String(
        (input.companyManual && input.companyName) || payload.companyName || companyHint || 'Company',
      ).trim();
      const pendingTitle = String(
        (input.jobTitleManual && input.jobTitle) || payload.jobTitle || jobTitleHint || 'Role',
      ).trim();
      const pendingOutcomes = (basePlan?.outcomes || []).map((item) =>
        item.status === 'applied' || item.status === 'needs_confirm'
          ? { ...item, status: 'needs_confirm', selected: true }
          : item);
      const overflowToken = approvedList.length
        ? issuePendingEditToken(this.registry, {
          sessionKey: input.sessionKey,
          resumeId: input.resumeId || '',
          workspace,
          folderSlug,
          baseVersion,
          masterFilename,
          masterHash: hashSnapshot(masterSource),
          draftHash: hashSnapshot(currentDraft),
          operations: approvedList.map(({ operationId, step }) => ({
            operationId, operation: step.operation, targetId: step.targetId, text: step.text,
          })),
          approved: approvedList,
          outcomes: pendingOutcomes,
          userMessage,
          companyName: pendingCompany,
          jobTitle: pendingTitle,
          sourceUrl,
          jobDescription,
          prepared,
          payload: {
            ...payload,
            baseRevision: prepared.context.revision,
            operations: approvedList.map(({ step }) => step),
          },
          evidenceScope,
          scopeFields,
          receipt: null,
          overflowOnly: true,
          shortenTargets,
          agentMeta: {
            agentId: agent.id,
            agentLabel: agent.label,
            model: input.model || existingMeta.model || 'default',
            usage: agentResult.usage || null,
          },
        })
        : '';
      return overflowToken
        ? { confirmToken: overflowToken, overflowEditable: true, overflowCandidates, shortenTargets }
        : {};
    };

    // Both direct saves and edits that actually need review use the same fitting
    // loop. Ask for a different edit on a failed attempt, keeping the original
    // facts and current base revision as the source of truth.
    const fitStructuredPlan = async (original, overflow, compile) => {
      const approved = (original.pending || original).approved.map(({ step }) => step);
      const limit = Math.min(2, this.config.maxRepairAttempts);
      let previousCandidate;
      for (let attempt = 0; attempt < limit; attempt += 1) {
        signal?.throwIfAborted();
        emit('stage', { jobId, step: 'repair', progress: 78, message: 'Fitting the resume on one page…' });
        const response = await this.#invokeAgent({
          agent, sessionKey, apiConfig, signal, emit, jobId,
          model: input.model || '', effort: input.effort || '',
          fallbackSchema: STRUCTURED_CHAT_OUTPUT_SCHEMA, schemaOverride: STRUCTURED_CHAT_OUTPUT_SCHEMA,
          prompt: buildStructuredChatPrompt({
            ...structuredPromptOptions,
            layoutRetry: { ...overflow, approved, keepRequestedWording: Boolean(verbatim),
              keepSeparateBullet, ...(previousCandidate && { previousCandidate }) },
          }),
        }).catch(() => null);
        signal?.throwIfAborted();
        const candidate = response?.data;
        if (candidate?.intent !== 'edit') return null;
        const fitted = preserveLayoutEdit(original, resolvePlan(candidate), verbatim, { keepSeparateBullet });
        previousCandidate = {
          outcome: fitted ? 'Still over one page. Make more room.' : 'This attempt failed the fact or placement checks. Rework the cited bullets.',
          operations: Array.isArray(candidate.operations) ? candidate.operations.slice(0, 6).map((step) => ({
            targetId: step?.targetId, operation: step?.operation, text: privacy.sanitizeText(String(step?.text || '').slice(0, 1000)),
          })) : [],
        };
        if (!fitted) continue;
        const result = await compile(fitted).catch((error) => {
          if (error.code !== 'RESUME_PAGE_OVERFLOW') throw error;
          overflow = error.layout;
          return null;
        });
        if (result) return result;
      }
      return null;
    };

    const stageAndEmitPendingConfirm = async (pendingPlan, { precomputedReceipt = null } = {}) => {
      const workspace = await fs.realpath(resumeRepoDir).catch(() => path.resolve(resumeRepoDir));
      const pendingCompany = String(
        (input.companyManual && input.companyName) || payload.companyName || companyHint || 'Company',
      ).trim();
      const pendingTitle = String(
        (input.jobTitleManual && input.jobTitle) || payload.jobTitle || jobTitleHint || 'Role',
      ).trim();

      const capturePendingReceipt = (candidateLatex, repairedFlag) => this.#captureStagingReceipt({
        jobId,
        resumeRepoDir,
        folderSlug,
        hasDraft,
        baseTexForSlots,
        candidateLatex,
        masterPath,
        masterLatex,
        previousExperience,
        companyName: pendingCompany,
        jobDescription,
        userMessage,
        privacy,
        repairedFlag,
        signal,
        emit,
      });

      let fittedPending = pendingPlan;
      let receipt = precomputedReceipt;
      if (!receipt) {
        try {
          receipt = await capturePendingReceipt(fittedPending.pending.latex, false);
        } catch (error) {
          if (error.code !== 'RESUME_PAGE_OVERFLOW') throw error;
          const overflow = error.layout;
          fittedPending = null;
          const localTightened = tightenPlanForOnePage({
            tex: baseTexForSlots, revisionId: baseVersion, plan: pendingPlan, userMessage, privacy,
          });
          if (localTightened?.pending) {
            try {
              receipt = await capturePendingReceipt(localTightened.pending.latex, true);
              fittedPending = localTightened;
            } catch (localErr) {
              if (localErr.code !== 'RESUME_PAGE_OVERFLOW') throw localErr;
            }
          }
          if (!receipt) {
            const fitted = await fitStructuredPlan(pendingPlan, overflow, async (plan) => ({
              plan, receipt: await capturePendingReceipt(plan.pending.latex, true),
            }));
            if (fitted) ({ plan: fittedPending, receipt } = fitted);
          }
        }
      }

      if (!fittedPending?.pending || !receipt) {
        const reason = 'The edit needs more room on one page. Your current version is still active.';
        const overflowMeta = await buildOverflowMeta(pendingPlan);
        return emitChat('clarify', reason, [{
          operation: 'edit', target: 'Resume', status: 'needs_clarification', kind: 'layout',
          choices: [
            { label: 'Shorten the additions', text: 'Keep the requested facts and placement from my previous edit. Use shorter wording to fit them on one page.' },
            { label: 'Choose a bullet to shorten', text: 'Keep the requested additions. To fit them on one page, shorten this existing bullet: ' },
          ],
        }, ...rejectUncommittedEdits(pendingPlan.outcomes, reason)], overflowMeta);
      }

      const fittedPayload = {
        ...payload,
        baseRevision: prepared.context.revision,
        operations: fittedPending.pending.approved.map(({ step }) => step),
      };
      const usedTargets = new Set(fittedPending.pending.approved.map(({ target }) => target.id));
      const shortenTargets = buildShortenTargets(prepared.document, usedTargets, privacy, 8);
      const confirmToken = issuePendingEditToken(this.registry, {
        sessionKey: input.sessionKey,
        resumeId: input.resumeId || '',
        workspace,
        folderSlug,
        baseVersion,
        masterFilename,
        masterHash: hashSnapshot(masterSource),
        draftHash: hashSnapshot(currentDraft),
        operations: fittedPending.pending.operations,
        approved: fittedPending.pending.approved,
        outcomes: fittedPending.pending.outcomes,
        userMessage,
        companyName: pendingCompany,
        jobTitle: pendingTitle,
        sourceUrl,
        jobDescription,
        prepared,
        payload: fittedPayload,
        evidenceScope,
        scopeFields,
        receipt,
        shortenTargets,
        agentMeta: {
          agentId: agent.id,
          agentLabel: agent.label,
          model: input.model || existingMeta.model || 'default',
          usage: agentResult.usage || null,
        },
      });
      if (!confirmToken) {
        return emitChat('clarify', 'Could not prepare edit preview. Confirm your session and try again.', fittedPending.pending.outcomes);
      }
      return emitChat(
        'confirm',
        'Review the formatted wording below and click Apply to update your resume.',
        fittedPending.pending.outcomes,
        { confirmToken, shortenTargets },
      );
    };

    const editPlan = prepared && intent === 'edit' ? resolvePlan(payload) : null;
    if (editPlan?.pending) {
      return stageAndEmitPendingConfirm(editPlan);
    }
    if (editPlan && !editPlan.latex) {
      return emitChat('clarify', 'No changes were saved.', editPlan.outcomes);
    }
    if (!editPlan && !authorizedEdit && !rawFullTex && !hasSlotEdits) {
      throw new ResumeEditRejected('The model returned no edit for the existing resume fields. Name the section or bullet to revise. No changes were saved.');
    }

    // Modification or Generation path -> resolve LaTeX, compile 1-page PDF + auto-repair + archive
    const baseTexForCompile = intent === 'generate' || !hasDraft ? masterLatex : currentLatex;
    const slotsOnly = shouldUseLatexSlots(activeSlots, userMessage);
    if (intent === 'generate' && hasDraft && (slotsOnly || !rawFullTex) &&
        !extractCompatibleSlotUpdates(masterLatex, currentLatex)) {
      throw new Error('The draft structure differs from the master. Use Regenerate Fresh to tailor from the master.');
    }
    const isFreshGenerate = intent === 'generate' || !hasDraft;
    const companyName = String(
      (input.companyManual && input.companyName) ||
        payload.companyName ||
        companyHint ||
        'Company',
    ).trim();
    const rawTex = editPlan?.latex || authorizedEdit?.latex || this.#resolveOutputLatex(baseTexForCompile, payload, {
      privacy, evidenceTex: masterLatex, jobDescription, companyName, preserveJobEvidence: intent === 'generate',
      userEvidence: userMessage, emit, jobId,
    });
    const jobTitle = String(
      (input.jobTitleManual && input.jobTitle) ||
        payload.jobTitle ||
        jobTitleHint ||
        'Role',
    ).trim();

    const names = buildOutputNames(companyName, jobTitle);
    const resolvedSlug = hasDraft && intent === 'edit' ? folderSlug : names.folderSlug;
    const pdfFilename = archivePdfFilename(hasDraft && intent === 'edit' ? existingMeta.pdfFilename : null, names.pdfFilename);

    const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, resolvedSlug);
    await assertArchiveFiles(targetDir, ['metadata.json', 'job.md', 'resume.tex', 'resume.pdf', pdfFilename]);
    await preserveLegacyOwnership(this.config, resolvedSlug);
    await fs.mkdir(targetDir, { recursive: true });

    const jobMdPath = path.join(targetDir, 'job.md');
    const texPath = path.join(targetDir, 'resume.tex');
    const namedPdfPath = path.join(targetDir, pdfFilename);

    async function checkBase() {
      signal?.throwIfAborted();
      if (await fs.readFile(masterPath, 'utf8').catch(() => null) !== masterSource) throw revisionConflict();
      if (hasDraft) {
        const nextTex = await readArchiveFile(texPath, 'utf8').catch(() => null);
        const nextMeta = await readArchiveMetadata(path.join(targetDir, 'metadata.json'));
        if (nextTex !== currentDraft || nextMeta?.activeVersion !== existingMeta.activeVersion) throw revisionConflict();
      } else if (await localPathStat(texPath)) {
        throw revisionConflict();
      }
    }
    if (editPlan) await checkBase();

    // Snapshot baseline v1 if editing a pre-existing folder with no revisions yet.
    const captureBaseline = async () => {
      if (!(hasDraft && intent === 'edit')) return null;
      const existingRevs = await this.listRevisions(resolvedSlug);
      if (existingRevs.length === 0) {
        const existingPdf = await this.resolveHistoryPdf(resolvedSlug);
        if (existingPdf) {
          return this.#saveRevisionSnapshot({
            folderSlug: resolvedSlug,
            texContent: currentDraft,
            pdfPath: existingPdf.pdfPath,
            meta: {
              createdAt: existingMeta.createdAt || startedAt,
              feedback: 'Baseline draft',
              mode: 'baseline',
              pageCount: existingMeta.pageCount ?? 1,
              overfullHboxCount: existingMeta.overfullHboxCount ?? 0,
              pdfFilename,
              matchedKeywords: existingMeta.matchedKeywords || [],
              missingKeywords: existingMeta.missingKeywords || [],
              changeSummary: existingMeta.changeSummary || [],
              editOutcomes: existingMeta.editOutcomes,
              experience: experienceProvenance(previousExperience.usage),
              sourceUrl,
            },
          });
        }
      }
      return null;
    };
    if (!editPlan) await captureBaseline();

    emit('stage', {
      jobId,
      step: 'compile',
      progress: 65,
      message: `Compiling updated LaTeX (${resolvedSlug}/resume.tex)…`,
    });

    const compileOptions = {
      jobId,
      targetDir,
      texPath,
      tailoredLatex: rawTex,
      masterLatex,
      companyName,
      jobDescription,
      userEvidence: userMessage,
      privacy,
      allowRepair: !authorizedEdit && !editPlan,
      experience: null,
      agent,
      sessionKey,
      model: input.model || '',
      effort: input.effort || '',
      apiConfig,
      signal,
      emit,
    };

    const finish = async (compiled, buildTexPath = null, plan = null) => {
      const { tailoredLatex, compileResult, attempts, repairNotes, experience = null } = compiled;
      if (plan) {
        payload.reply = attempts ? 'Saved your changes on one page.' : 'Saved your changes.';
        const descriptions = {
          rewrite_bullet: 'Rewrote text in',
          append_bullet: 'Added a bullet to',
          delete_bullet: 'Removed a bullet from',
          reorder_bullets: 'Reordered bullets in',
          add_skills: 'Added skills to',
          rewrite_skills: 'Updated skills in',
        };
        payload.changeSummary = plan.outcomes.filter(({ status }) => status === 'applied')
          .map(({ operation, target }) => `${descriptions[operation] || 'Updated'} ${target}.`);
      }
      noteExperience(payload, experience);
      const reply = String(payload.reply || '').trim() || 'Done.';
      const staged = Boolean(buildTexPath);
      if (staged) await checkBase();
      if (!staged && compileResult.pdfPath !== namedPdfPath) await fs.copyFile(compileResult.pdfPath, namedPdfPath);
      const jobMd = isFreshGenerate || !existingJobMd
        ? buildJobMarkdown({
          companyName,
          jobTitle,
          sourceUrl,
          extractedKeywords: payload.extractedKeywords,
          jobDescription,
        })
        : null;
      if (jobMd !== null && !staged) await fs.writeFile(jobMdPath, jobMd, 'utf8');

      let baseline;
      let snapshot;
      let published = false;
      try {
        if (staged) baseline = await captureBaseline();
        const completedAt = new Date().toISOString();
        snapshot = await this.#saveRevisionSnapshot({
          folderSlug: resolvedSlug,
          texContent: tailoredLatex + '\n',
          pdfPath: staged ? compileResult.pdfPath : namedPdfPath,
          meta: {
            createdAt: completedAt,
            feedback: userMessage,
            mode: intent,
            pageCount: compileResult.logSummary.pageCount,
            overfullHboxCount: compileResult.logSummary.overfullHbox.length,
            pdfFilename,
            matchedKeywords: payload.matchedKeywords || existingMeta.matchedKeywords || [],
            missingKeywords: payload.missingKeywords || existingMeta.missingKeywords || [],
            changeSummary: payload.changeSummary || [],
            editOutcomes: plan?.outcomes,
            experience,
            sourceUrl,
          },
        });

        const resultRecord = {
          ...existingMeta,
          jobId,
          intent,
          reply,
          createdAt: existingMeta.createdAt || completedAt,
          updatedAt: completedAt,
          startedAt,
          agentId: agent.id,
          agentLabel: agent.label,
          model: input.model || existingMeta.model || 'default',
          masterUsed: masterFilename,
          companyName,
          jobTitle,
          sourceUrl,
          folderSlug: resolvedSlug,
          pdfFilename,
          wslDir: targetDir,
          texPath,
          jobMdPath,
          pdfPath: namedPdfPath,
          standardPdfPath: path.join(targetDir, 'resume.pdf'),
          pdfSizeBytes: compileResult.pdfSizeBytes,
          pageCount: compileResult.logSummary.pageCount,
          isOnePage: compileResult.logSummary.isOnePage,
          overfullHboxCount: compileResult.logSummary.overfullHbox.length,
          maxOverfullHboxPt: compileResult.logSummary.maxOverfullHboxPt,
          overfullVboxCount: compileResult.logSummary.overfullVbox.length,
          repairAttempts: attempts,
          repairNotes,
          lastFeedback: userMessage,
          matchedKeywords: Array.isArray(payload.matchedKeywords)
            ? payload.matchedKeywords
            : existingMeta.matchedKeywords || [],
          missingKeywords: Array.isArray(payload.missingKeywords)
            ? payload.missingKeywords
            : existingMeta.missingKeywords || [],
          changeSummary: Array.isArray(payload.changeSummary) ? payload.changeSummary : [],
          editOutcomes: plan?.outcomes || [],
          experience,
          impactGaps: Array.isArray(payload.impactGaps)
            ? payload.impactGaps
            : existingMeta.impactGaps || [],
          usage: agentResult.usage || null,
          activeVersion: snapshot.version,
          revisions: snapshot.revisions,
          downloadUrl: `/api/jobs/${jobId}/pdf`,
          tailoredDownloadUrl: `/api/tailored/${resolvedSlug}/pdf`,
        };

        const metadataPath = path.join(targetDir, 'metadata.json');
        const metadataText = JSON.stringify(resultRecord, null, 2) + '\n';
        if (staged) {
          const files = new Map([
            [texPath, { source: buildTexPath }],
            [resultRecord.standardPdfPath, { source: compileResult.pdfPath }],
            [namedPdfPath, { source: compileResult.pdfPath }],
          ]);
          if (jobMd !== null) files.set(jobMdPath, { text: jobMd });
          files.set(metadataPath, { text: metadataText });
          await publishArchiveFiles(files, checkBase);
        } else {
          await fs.writeFile(metadataPath, metadataText, 'utf8');
        }
        published = true;
        if (plan) {
          resultRecord.editOutcomes = offerSavedExperiences({
            registry: this.registry, prepared, plan, sessionKey: input.sessionKey,
            config: this.config, masterPath, masterTex: masterLatex, revision: snapshot.version,
          });
        }
        this.jobs.set(jobId, resultRecord);
        if (structured) carryChatEvidence(this.registry, evidenceScope, chatEvidenceScope({ ...scopeFields, folderSlug: resolvedSlug }));

        emit('stage', {
          jobId,
          step: 'done',
          progress: 100,
          message: `Ready: ${pdfFilename} (v${snapshot.version}, ${resultRecord.pageCount ?? '?'} page)`,
        });
        emit('done', resultRecord);

        return resultRecord;
      } catch (error) {
        if (staged && !published) {
          await snapshot?.rollback();
          await baseline?.rollback();
        }
        throw error;
      }
    };

    if (!editPlan) return finish(await this.#compileWithAutoRepair(compileOptions));
    const compileVerifiedEdit = (plan, repaired = false) => {
      const protectedSlotIds = protectedSlotIdsForEdit(baseTexForSlots, plan.latex);
      const expOpt = compileOptions.experience ? { ...compileOptions.experience, protectedSlotIds } : compileOptions.experience;
      return this.#withCompiledDraft({ ...compileOptions, tailoredLatex: plan.latex, experience: expOpt }, async (compiled, buildTexPath) => {
        if (compiled.compileResult.logSummary.hasSevereOverfull) throw resumePageOverflow(compiled.compileResult.logSummary);
        const result = repaired ? { ...compiled, attempts: 1, repairNotes: ['Tightened verified wording to fit one page.'] } : compiled;
        return finish(result, buildTexPath, plan);
      });
    };
    let overflow;
    try {
      return await compileVerifiedEdit(editPlan);
    } catch (error) {
      if (error.code !== 'RESUME_PAGE_OVERFLOW') throw error;
      overflow = error.layout;
    }

    const compileFitted = async (plan) => {
      await checkBase();
      if (!plan.pending) return compileVerifiedEdit(plan, true);
      const receipt = await this.#captureStagingReceipt({
        jobId,
        resumeRepoDir,
        folderSlug,
        hasDraft,
        baseTexForSlots,
        candidateLatex: plan.pending.latex,
        masterPath,
        masterLatex,
        previousExperience,
        companyName,
        jobDescription,
        userMessage,
        privacy,
        repairedFlag: true,
        signal,
        emit,
      });
      await checkBase();
      return stageAndEmitPendingConfirm(plan, { precomputedReceipt: receipt });
    };
    const localTightened = tightenPlanForOnePage({
      tex: baseTexForSlots, revisionId: baseVersion, plan: editPlan, userMessage, privacy, allowRoutineRewrite: true,
    });
    if (localTightened) {
      try {
        return await compileFitted(localTightened);
      } catch (error) {
        if (error.code !== 'RESUME_PAGE_OVERFLOW') throw error;
        overflow = error.layout;
      }
    }
    const fitted = await fitStructuredPlan(editPlan, overflow, compileFitted);
    if (fitted) return fitted;

    const reason = 'The edit needs more room on one page. Your current version is still active.';
    const overflowMeta = await buildOverflowMeta(editPlan);
    return emitChat('clarify', reason, [{
      operation: 'edit', target: 'Resume', status: 'needs_clarification', kind: 'layout',
      choices: [
        { label: 'Shorten the additions', text: 'Keep the requested facts and placement from my previous edit. Use shorter wording to fit them on one page.' },
        { label: 'Choose a bullet to shorten', text: 'Keep the requested additions. To fit them on one page, shorten this existing bullet: ' },
      ],
    }, ...rejectUncommittedEdits(editPlan.outcomes, reason)], overflowMeta);
  }

  async #captureStagingReceipt({
    jobId,
    resumeRepoDir,
    folderSlug,
    hasDraft,
    baseTexForSlots,
    candidateLatex,
    masterPath,
    masterLatex,
    previousExperience,
    companyName,
    jobDescription,
    userMessage,
    privacy,
    repairedFlag = false,
    signal,
    emit = () => {},
  }) {
    const stagingDir = hasDraft
      ? await resolveLocalDraftDirectory(resumeRepoDir, folderSlug)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-confirm-'));
    try {
      if (!hasDraft) {
        const repoEntries = await fs.readdir(resumeRepoDir, { withFileTypes: true }).catch(() => []);
        await Promise.all(repoEntries
          .filter((entry) => entry.isFile() && !/\.(?:tex|pdf|log|aux|out)$/i.test(entry.name))
          .map((entry) => fs.copyFile(path.join(resumeRepoDir, entry.name), path.join(stagingDir, entry.name)).catch(() => {})));
      }
      const protectedSlotIds = protectedSlotIdsForEdit(baseTexForSlots, candidateLatex);
      return await this.#withCompiledDraft({
        jobId,
        targetDir: stagingDir,
        texPath: path.join(stagingDir, 'resume.tex'),
        tailoredLatex: candidateLatex,
        masterLatex,
        companyName,
        jobDescription,
        userEvidence: userMessage,
        privacy,
        allowRepair: false,
        experience: null,
        signal,
        emit,
      }, async (compiled) => {
        if (compiled.compileResult.logSummary.hasSevereOverfull) {
          throw resumePageOverflow(compiled.compileResult.logSummary);
        }
        const compiledPdf = await fs.readFile(compiled.compileResult.pdfPath);
        return {
          compiledTex: compiled.tailoredLatex,
          compiledPdf,
          logSummary: compiled.compileResult.logSummary,
          pdfSizeBytes: compiled.compileResult.pdfSizeBytes,
          experience: compiled.experience || null,
          appliedExperience: compiled.appliedExperience || null,
          attempts: repairedFlag ? 1 : compiled.attempts,
          repairNotes: repairedFlag ? ['Tightened verified wording to fit one page.'] : compiled.repairNotes,
        };
      });
    } finally {
      if (!hasDraft) await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async previewStructuredEdit(body, { signal } = {}) {
    return runPendingEditPreview(this.registry, body, async (entry, validated) => {
      const jobId = crypto.randomUUID();
      const resumeRepoDir = this.config.resumeRepoDir;
      const masterPath = path.join(resumeRepoDir, entry.masterFilename);
      const masterSource = await fs.readFile(masterPath, 'utf8').catch(() => null);
      if (masterSource === null) throw revisionConflict();
      const masterHash = hashSnapshot(masterSource);
      if (!validated.repreviewOnLatest && masterHash !== entry.masterHash) throw revisionConflict();
      const { latex: masterLatex } = unwrapExperience(masterSource);

      let hasDraft = false;
      let currentDraft = '';
      let baseVersion = 0;
      const folderSlug = entry.folderSlug || buildOutputNames(entry.companyName, entry.jobTitle).folderSlug;
      const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, folderSlug);
      if (entry.folderSlug || await localPathStat(path.join(targetDir, 'resume.tex'))) {
        currentDraft = await readArchiveFile(path.join(targetDir, 'resume.tex'), 'utf8').catch(() => '');
        const existingMeta = await readArchiveMetadata(path.join(targetDir, 'metadata.json')) || {};
        if (!entry.folderSlug && (existingMeta.masterUsed !== entry.masterFilename ||
            existingMeta.companyName !== entry.companyName || existingMeta.jobTitle !== entry.jobTitle ||
            (existingMeta.sourceUrl || '') !== (entry.sourceUrl || ''))) {
          throw revisionConflict();
        }
        const activeVersion = existingMeta.activeVersion || (await this.listRevisions(folderSlug)).at(-1)?.version || 1;
        if (!currentDraft.trim()) throw revisionConflict();
        if (!validated.repreviewOnLatest &&
            (hashSnapshot(currentDraft) !== entry.draftHash || activeVersion !== entry.baseVersion)) {
          throw revisionConflict();
        }
        hasDraft = true;
        baseVersion = activeVersion;
      }
      const draftHash = hashSnapshot(currentDraft);
      const previousExperience = unwrapExperience(hasDraft ? currentDraft : '');
      const baseTexForSlots = hasDraft ? previousExperience.latex : masterLatex;
      const privacy = createResumePrivacy(masterLatex, baseTexForSlots);
      const doc = describeStructuredEditDocument(baseTexForSlots, { revisionId: baseVersion });

      const editsByOp = new Map(validated.edits.map((item) => [item.operationId, item.text]));
      const remappedApproved = [];
      const alreadyPresent = new Set();
      for (const item of entry.approved || []) {
        const target = remapTargetOnDocument(doc, item.target, item.originalText || item.target?.text);
        if (!target) {
          throw Object.assign(new Error('The original bullet or role changed. Choose the intended target in the latest resume.'), {
            code: 'RESUME_TARGET_CHANGED', statusCode: 409,
          });
        }
        const edited = editsByOp.has(item.operationId);
        let nextText = edited ? editsByOp.get(item.operationId) : item.step.text;
        if (item.step.operation === 'reorder_bullets' && Array.isArray(target.bulletIds)) {
          const oldIds = String(nextText || '').split(/[\s,;|]+/).map((s) => s.trim()).filter(Boolean);
          const oldTargetsById = new Map((entry.prepared?.document?.targets || []).map((t) => [t.id, t]));
          const remappedIds = oldIds.map((oldId) => {
            if (target.bulletIds.includes(oldId)) return oldId;
            const prevBullet = oldTargetsById.get(oldId);
            const matched = prevBullet ? remapTargetOnDocument(doc, prevBullet) : null;
            return matched?.id || '';
          });
          if (remappedIds.some((id) => !id)) {
            throw Object.assign(new Error('One of the reordered bullets changed. Send your edit request again.'), {
              code: 'RESUME_TARGET_CHANGED', statusCode: 409,
            });
          }
          nextText = remappedIds.join(', ');
        }
        if (item.step.operation === 'append_bullet' && findExistingBullet(doc, target, nextText)) {
          alreadyPresent.add(item.operationId);
          continue;
        }
        remappedApproved.push({
          ...item,
          target,
          step: { ...item.step, targetId: target.id, text: nextText },
          appliedText: nextText,
          ...(edited ? { reviewReason: 'Updated wording — ready to apply.' } : {}),
        });
      }
      const allOpIds = remappedApproved.map((item) => item.operationId);
      const selectedSet = validated.selectedOperationIds
        ? new Set(validated.selectedOperationIds.filter((id) => allOpIds.includes(id)))
        : new Set(allOpIds);
      if (!selectedSet.size) {
        throw invalidEditPreview(alreadyPresent.size
          ? 'This bullet is already in this role. Edit its wording or discard the duplicate.'
          : 'Select at least one change to preview.');
      }

      const usedTargetIds = new Set(remappedApproved.map(({ target }) => target.id));
      const activeExtraShortens = body.extraShortens !== undefined
        ? validated.extraShortens
        : (entry.extraShortens || []);
      const resolvedShortens = [];
      for (const item of activeExtraShortens) {
        const old = entry.shortenTargets?.find((target) => target.targetId === item.targetId);
        const descriptor = old && { ...old, id: old.targetId, operation: 'rewrite_bullet' };
        const target = remapTargetOnDocument(doc, descriptor);
        if (!target || usedTargetIds.has(target.id)) {
          throw invalidEditPreview('The bullet selected to shorten changed. Choose Keep original or select it again on the latest draft.');
        }
        if (item.text !== target.text) resolvedShortens.push({ targetId: target.id, text: item.text, target });
      }

      const compileOps = [
        ...remappedApproved
          .filter((item) => selectedSet.has(item.operationId))
          .map(({ step }) => ({ operation: step.operation, targetId: step.targetId, text: step.text })),
        ...resolvedShortens.map(({ targetId, text }) => ({ operation: 'rewrite_bullet', targetId, text })),
      ];
      let rendered;
      try {
        rendered = applyStructuredEdits(baseTexForSlots, { revisionId: baseVersion, operations: compileOps });
      } catch (error) {
        throw invalidEditPreview(error.message || 'Check the wording and re-preview this edit.');
      }

      const renderedByTarget = new Map(rendered.applied.map((a) => [a.targetId, a.text]));
      const finalizedApproved = remappedApproved.map((item) => ({
        ...item,
        appliedText: renderedByTarget.get(item.target.id) || item.appliedText,
      }));
      const approvedByOp = new Map(finalizedApproved.map((item) => [item.operationId, item]));
      const updatedOutcomes = (entry.outcomes || []).filter((item) =>
        item.kind !== 'layout_shorten' || item.status === 'applied').map((item) => {
        if (alreadyPresent.has(item.operationId)) {
          return { ...item, status: 'needs_clarification', kind: 'duplicate', selected: false,
            message: 'This bullet is already in this role.' };
        }
        const match = item.operationId ? approvedByOp.get(item.operationId) : null;
        if (!match) return item;
        return {
          ...item,
          status: 'needs_confirm',
          targetId: match.target.id,
          text: privacy.sanitizeText(match.appliedText),
          selected: selectedSet.has(match.operationId),
          ...(editsByOp.has(match.operationId) ? { message: 'Updated wording — ready to apply.' } : {}),
        };
      });
      for (const { target, targetId } of resolvedShortens) {
        updatedOutcomes.push({
          kind: 'layout_shorten', operation: 'rewrite_bullet', targetId, status: 'needs_confirm',
          target: privacy.sanitizeText([target.section, target.role?.organization, target.role?.title, target.role?.dates].filter(Boolean).join(' · ')),
          originalText: privacy.sanitizeText(target.text),
          text: privacy.sanitizeText(renderedByTarget.get(targetId)),
          message: 'This bullet will also be shortened to fit the selected changes on one page.',
        });
      }
      const shortenedIds = new Set(resolvedShortens.map(({ targetId }) => targetId));
      const shortenTargets = buildShortenTargets(doc, usedTargetIds, privacy, 8, shortenedIds);
      const updatedOperations = finalizedApproved.map(({ operationId, step }) => ({
        operationId, operation: step.operation, targetId: step.targetId, text: step.text,
      }));
      const overflowCandidates = finalizedApproved.map((item) => ({
        operationId: item.operationId,
        targetId: item.target.id,
        operation: item.step.operation,
        target: privacy.sanitizeText([item.target.section, [item.target.role?.organization, item.target.role?.title, item.target.role?.dates].filter(Boolean).join(' · ')].filter(Boolean).join(' · ')),
        text: privacy.sanitizeText(item.appliedText),
        ...(item.sourceQuote ? { sourceQuote: item.sourceQuote } : {}),
        ...(item.originalText ? { originalText: item.originalText } : {}),
      }));

      try {
        const receipt = await this.#captureStagingReceipt({
          jobId,
          resumeRepoDir,
          folderSlug: hasDraft ? folderSlug : '',
          hasDraft,
          baseTexForSlots,
          candidateLatex: rendered.latex,
          masterPath,
          masterLatex,
          previousExperience,
          companyName: entry.companyName,
          jobDescription: entry.jobDescription,
          userMessage: entry.userMessage,
          privacy,
          repairedFlag: resolvedShortens.length > 0 || editsByOp.size > 0,
          signal,
        });
        const receiptWithSelection = { ...receipt, operationIds: [...selectedSet] };
        const updatedPayload = {
          ...entry,
          folderSlug: hasDraft ? folderSlug : '',
          baseVersion,
          masterHash,
          draftHash,
          operations: updatedOperations,
          approved: finalizedApproved,
          outcomes: updatedOutcomes,
          extraShortens: resolvedShortens.map(({ targetId, text }) => ({ targetId, text })),
          shortenTargets,
          receipt: receiptWithSelection,
          overflowOnly: false,
        };
        return {
          updatedPayload,
          response: {
            ok: true,
            overflow: false,
            pageCount: receipt.logSummary.pageCount,
            editOutcomes: updatedOutcomes,
            shortenTargets,
            extraShortens: updatedPayload.extraShortens,
          },
        };
      } catch (error) {
        if (error.code !== 'RESUME_PAGE_OVERFLOW') throw error;
        const updatedPayload = {
          ...entry,
          folderSlug: hasDraft ? folderSlug : '',
          baseVersion,
          masterHash,
          draftHash,
          operations: updatedOperations,
          approved: finalizedApproved,
          outcomes: updatedOutcomes,
          extraShortens: resolvedShortens.map(({ targetId, text }) => ({ targetId, text })),
          shortenTargets,
          receipt: null,
          overflowOnly: true,
        };
        return {
          updatedPayload,
          response: {
            ok: false,
            overflow: true,
            pageCount: error.layout?.pageCount || 2,
            maxOverfullHboxPt: error.layout?.maxOverfullHboxPt || 0,
            message: 'Still over one page. Shorten the wording or trim another bullet below, then re-preview.',
            editOutcomes: updatedOutcomes,
            overflowCandidates,
            shortenTargets,
            extraShortens: updatedPayload.extraShortens,
          },
        };
      }
    });
  }

  async confirmStructuredEdit(body, { signal } = {}) {
    return runPendingEditConfirmation(this.registry, body, async (entry, validated) => {
      const jobId = crypto.randomUUID();
      const startedAt = new Date().toISOString();
      const resumeRepoDir = this.config.resumeRepoDir;
      const masterPath = path.join(resumeRepoDir, entry.masterFilename);
      const masterSource = await fs.readFile(masterPath, 'utf8').catch(() => null);
      if (masterSource === null || hashSnapshot(masterSource) !== entry.masterHash) throw revisionConflict();
      const { latex: masterLatex } = unwrapExperience(masterSource);

      let folderSlug = entry.folderSlug;
      let hasDraft = false;
      let currentDraft = '';
      let existingMeta = {};
      let existingJobMd = '';
      if (folderSlug) {
        const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, folderSlug);
        currentDraft = await readArchiveFile(path.join(targetDir, 'resume.tex'), 'utf8').catch(() => '');
        existingMeta = await readArchiveMetadata(path.join(targetDir, 'metadata.json')) || {};
        existingJobMd = await readArchiveFile(path.join(targetDir, 'job.md'), 'utf8').catch(() => '');
        const activeVersion = existingMeta.activeVersion || (await this.listRevisions(folderSlug)).at(-1)?.version || 1;
        if (!currentDraft.trim() || hashSnapshot(currentDraft) !== entry.draftHash || activeVersion !== entry.baseVersion) {
          throw revisionConflict();
        }
        hasDraft = true;
      }

      const previousExperience = unwrapExperience(hasDraft ? currentDraft : '');
      const baseTexForSlots = hasDraft ? previousExperience.latex : masterLatex;
      const privacy = createResumePrivacy(masterLatex, baseTexForSlots);

      const allApproved = Array.isArray(entry.approved) ? entry.approved : [];
      const allOpIds = allApproved.map((item) => item.operationId).filter(Boolean);
      const requestedIds = validated?.selectedOperationIds || null;
      const selectedSet = requestedIds
        ? new Set(requestedIds.filter((id) => allOpIds.includes(id)))
        : new Set(allOpIds);
      if (allOpIds.length && !selectedSet.size) {
        throw confirmEditUnavailable('Select at least one change to apply.');
      }
      const isFullApply = allOpIds.every((id) => selectedSet.has(id));
      const selectedApproved = isFullApply ? allApproved : allApproved.filter((item) => selectedSet.has(item.operationId));
      const remainingApproved = isFullApply ? [] : allApproved.filter((item) => !selectedSet.has(item.operationId));

      const receiptOpIds = Array.isArray(entry.receipt?.operationIds) ? entry.receipt.operationIds : null;
      const receiptMatchesSelection = receiptOpIds
        ? receiptOpIds.length === selectedSet.size && receiptOpIds.every((id) => selectedSet.has(id))
        : isFullApply;

      let receipt = entry.receipt;
      if (!receiptMatchesSelection) {
        const compileOps = [
          ...selectedApproved.map(({ step }) => ({ operation: step.operation, targetId: step.targetId, text: step.text })),
          ...(entry.extraShortens || []).map(({ targetId, text }) => ({ operation: 'rewrite_bullet', targetId, text })),
        ];
        let partialRendered;
        try {
          partialRendered = applyStructuredEdits(baseTexForSlots, { revisionId: entry.baseVersion, operations: compileOps });
        } catch {
          throw confirmEditUnavailable('Could not apply the selected changes to this template.');
        }
        try {
          receipt = await this.#captureStagingReceipt({
            jobId,
            resumeRepoDir,
            folderSlug,
            hasDraft,
            baseTexForSlots,
            candidateLatex: partialRendered.latex,
            masterPath,
            masterLatex,
            previousExperience,
            companyName: entry.companyName,
            jobDescription: entry.jobDescription,
            userMessage: entry.userMessage,
            privacy,
            repairedFlag: Boolean(entry.extraShortens?.length),
            signal,
          });
        } catch (error) {
          if (error.code === 'RESUME_PAGE_OVERFLOW') {
            throw confirmEditUnavailable('The selected changes do not fit on one page. Shorten the wording and re-preview first.');
          }
          throw error;
        }
      }

      if (!receipt?.compiledTex || !Buffer.isBuffer(receipt.compiledPdf)) {
        throw confirmEditUnavailable();
      }
      if (receipt.appliedExperience && this.experienceLibrary) {
        const latest = await this.experienceLibrary.confirmed(masterPath).catch(() => []);
        const stillConfirmed = latest.some((entry) => matchesSavedExperience(entry, receipt.appliedExperience));
        if (!stillConfirmed) {
          throw confirmEditUnavailable('The experience used in this preview changed. Send your edit request again.');
        }
      }

      const isFreshGenerate = !hasDraft;
      const names = buildOutputNames(entry.companyName, entry.jobTitle);
      const resolvedSlug = hasDraft ? folderSlug : names.folderSlug;
      const pdfFilename = archivePdfFilename(hasDraft ? existingMeta.pdfFilename : null, names.pdfFilename);
      const targetDir = await resolveLocalDraftDirectory(resumeRepoDir, resolvedSlug);
      await assertArchiveFiles(targetDir, ['metadata.json', 'job.md', 'resume.tex', 'resume.pdf', pdfFilename]);
      await preserveLegacyOwnership(this.config, resolvedSlug);
      await fs.mkdir(targetDir, { recursive: true });

      const jobMdPath = path.join(targetDir, 'job.md');
      const texPath = path.join(targetDir, 'resume.tex');
      const namedPdfPath = path.join(targetDir, pdfFilename);

      const checkBase = async () => {
        signal?.throwIfAborted();
        if (await fs.readFile(masterPath, 'utf8').catch(() => null) !== masterSource) throw revisionConflict();
        if (hasDraft) {
          const nextTex = await readArchiveFile(texPath, 'utf8').catch(() => null);
          const nextMeta = await readArchiveMetadata(path.join(targetDir, 'metadata.json'));
          if (nextTex !== currentDraft || nextMeta?.activeVersion !== existingMeta.activeVersion) throw revisionConflict();
        } else if (await localPathStat(texPath)) {
          throw revisionConflict();
        }
      };
      await checkBase();

      const captureBaseline = async () => {
        if (!hasDraft) return null;
        const existingRevs = await this.listRevisions(resolvedSlug);
        if (existingRevs.length === 0) {
          const existingPdf = await this.resolveHistoryPdf(resolvedSlug);
          if (existingPdf) {
            return this.#saveRevisionSnapshot({
              folderSlug: resolvedSlug,
              texContent: currentDraft,
              pdfPath: existingPdf.pdfPath,
              meta: {
                createdAt: existingMeta.createdAt || startedAt,
                feedback: 'Baseline draft',
                mode: 'baseline',
                pageCount: existingMeta.pageCount ?? 1,
                overfullHboxCount: existingMeta.overfullHboxCount ?? 0,
                pdfFilename,
                matchedKeywords: existingMeta.matchedKeywords || [],
                missingKeywords: existingMeta.missingKeywords || [],
                changeSummary: existingMeta.changeSummary || [],
                editOutcomes: existingMeta.editOutcomes,
                experience: experienceProvenance(previousExperience.usage),
                sourceUrl: entry.sourceUrl,
              },
            });
          }
        }
        return null;
      };

      const appliedOutcomes = (entry.outcomes || []).map((item) => {
        if (item.status !== 'needs_confirm') return item;
        if (!item.operationId || selectedSet.has(item.operationId)) {
          return { ...item, status: 'applied', message: 'Applied to this version.', selected: true };
        }
        return { ...item, status: 'needs_confirm', selected: true };
      });
      const descriptions = {
        rewrite_bullet: 'Rewrote text in',
        append_bullet: 'Added a bullet to',
        delete_bullet: 'Removed a bullet from',
        reorder_bullets: 'Reordered bullets in',
        add_skills: 'Added skills to',
        rewrite_skills: 'Updated skills in',
      };
      const changeSummary = appliedOutcomes.filter(({ status }) => status === 'applied')
        .map(({ operation, target }) => `${descriptions[operation] || 'Updated'} ${target}.`);
      const reply = remainingApproved.length
        ? 'Applied the selected changes. Remaining items are still ready below.'
        : receipt.attempts ? 'Saved the verified changes on one page.' : 'Saved the verified changes.';
      const texContent = receipt.compiledTex + '\n';
      const pdfBytes = receipt.compiledPdf;
      const logSummary = receipt.logSummary || { pageCount: 1, isOnePage: true, overfullHbox: [], maxOverfullHboxPt: 0, overfullVbox: [] };

      let baseline;
      let snapshot;
      let published = false;
      let remainingConfirmToken = '';
      try {
        baseline = await captureBaseline();
        const completedAt = new Date().toISOString();
        snapshot = await this.#saveRevisionSnapshot({
          folderSlug: resolvedSlug,
          texContent,
          pdfBytes,
          meta: {
            createdAt: completedAt,
            feedback: entry.userMessage,
            mode: 'edit',
            pageCount: logSummary.pageCount,
            overfullHboxCount: logSummary.overfullHbox?.length || 0,
            pdfFilename,
            matchedKeywords: existingMeta.matchedKeywords || [],
            missingKeywords: existingMeta.missingKeywords || [],
            changeSummary,
            editOutcomes: appliedOutcomes,
            experience: receipt.experience || null,
            sourceUrl: entry.sourceUrl,
          },
        });
        const resultRecord = {
          ...existingMeta,
          jobId,
          intent: 'edit',
          reply,
          createdAt: existingMeta.createdAt || completedAt,
          updatedAt: completedAt,
          startedAt,
          agentId: entry.agentMeta.agentId,
          agentLabel: entry.agentMeta.agentLabel,
          model: entry.agentMeta.model,
          masterUsed: entry.masterFilename,
          companyName: entry.companyName,
          jobTitle: entry.jobTitle,
          sourceUrl: entry.sourceUrl,
          folderSlug: resolvedSlug,
          pdfFilename,
          wslDir: targetDir,
          texPath,
          jobMdPath,
          pdfPath: namedPdfPath,
          standardPdfPath: path.join(targetDir, 'resume.pdf'),
          pdfSizeBytes: receipt.pdfSizeBytes ?? pdfBytes.length,
          pageCount: logSummary.pageCount,
          isOnePage: logSummary.isOnePage,
          overfullHboxCount: logSummary.overfullHbox?.length || 0,
          maxOverfullHboxPt: logSummary.maxOverfullHboxPt || 0,
          overfullVboxCount: logSummary.overfullVbox?.length || 0,
          repairAttempts: receipt.attempts || 0,
          repairNotes: receipt.repairNotes || [],
          lastFeedback: entry.userMessage,
          matchedKeywords: existingMeta.matchedKeywords || [],
          missingKeywords: existingMeta.missingKeywords || [],
          changeSummary,
          editOutcomes: appliedOutcomes,
          experience: receipt.experience || null,
          impactGaps: existingMeta.impactGaps || [],
          usage: entry.agentMeta.usage,
          activeVersion: snapshot.version,
          revisions: snapshot.revisions,
          downloadUrl: `/api/jobs/${jobId}/pdf`,
          tailoredDownloadUrl: `/api/tailored/${resolvedSlug}/pdf`,
        };
        const jobMd = isFreshGenerate || !existingJobMd
          ? buildJobMarkdown({
            companyName: entry.companyName,
            jobTitle: entry.jobTitle,
            sourceUrl: entry.sourceUrl,
            extractedKeywords: entry.payload?.extractedKeywords,
            jobDescription: entry.jobDescription,
          })
          : null;
        const files = new Map([
          [texPath, { text: texContent }],
          [resultRecord.standardPdfPath, { data: pdfBytes }],
          [namedPdfPath, { data: pdfBytes }],
          [path.join(targetDir, 'metadata.json'), { text: JSON.stringify(resultRecord, null, 2) + '\n' }],
        ]);
        if (jobMd !== null) files.set(jobMdPath, { text: jobMd });
        let remainingOverflowEditable = false;
        let remainingShortenTargets = [];
        if (remainingApproved.length) {
          const nextUnwrapped = unwrapExperience(texContent);
          const nextDoc = describeStructuredEditDocument(nextUnwrapped.latex, { revisionId: snapshot.version });
          const nextPrivacy = createResumePrivacy(masterLatex, nextUnwrapped.latex);
          const remapped = [];
          for (const item of remainingApproved) {
            const target = remapTargetOnDocument(nextDoc, item.target, item.originalText || item.target?.text);
            if (!target) throw revisionConflict();
            remapped.push({
              ...item,
              target,
              step: { ...item.step, targetId: target.id },
            });
          }
          const remOps = remapped.map(({ operationId, step }) => ({
            operationId, operation: step.operation, targetId: step.targetId, text: step.text,
          }));
          const usedIds = new Set(remapped.map(({ target }) => target.id));
          remainingShortenTargets = buildShortenTargets(nextDoc, usedIds, nextPrivacy, 8);
          const remRendered = applyStructuredEdits(nextUnwrapped.latex, { revisionId: snapshot.version, operations: remOps });
          let remReceipt = null;
          try {
            remReceipt = await this.#captureStagingReceipt({
              jobId: crypto.randomUUID(),
              resumeRepoDir,
              folderSlug: resolvedSlug,
              hasDraft: true,
              baseTexForSlots: nextUnwrapped.latex,
              candidateLatex: remRendered.latex,
              masterPath,
              masterLatex,
              previousExperience: nextUnwrapped,
              companyName: entry.companyName,
              jobDescription: entry.jobDescription,
              userMessage: entry.userMessage,
              privacy: nextPrivacy,
              signal,
            });
          } catch (remErr) {
            if (remErr.code !== 'RESUME_PAGE_OVERFLOW') throw remErr;
            remainingOverflowEditable = true;
          }
          remainingConfirmToken = issuePendingEditToken(this.registry, {
            sessionKey: body.sessionKey,
            resumeId: entry.resumeId,
            workspace: entry.workspace,
            folderSlug: resolvedSlug,
            baseVersion: snapshot.version,
            masterFilename: entry.masterFilename,
            masterHash: entry.masterHash,
            draftHash: hashSnapshot(texContent),
            operations: remOps,
            approved: remapped,
            outcomes: resultRecord.editOutcomes,
            userMessage: entry.userMessage,
            companyName: entry.companyName,
            jobTitle: entry.jobTitle,
            sourceUrl: entry.sourceUrl,
            jobDescription: entry.jobDescription,
            prepared: entry.prepared,
            payload: entry.payload,
            evidenceScope: entry.evidenceScope,
            scopeFields: entry.scopeFields,
            receipt: remReceipt,
            overflowOnly: remainingOverflowEditable,
            shortenTargets: remainingShortenTargets,
            agentMeta: entry.agentMeta,
          });
          if (!remainingConfirmToken) throw confirmEditUnavailable('Could not prepare the remaining changes. Retry this selection.');
        }

        await publishArchiveFiles(files, checkBase);
        published = true;
        resultRecord.editOutcomes = offerSavedExperiences({
          registry: this.registry,
          prepared: entry.prepared,
          plan: { approved: selectedApproved, outcomes: appliedOutcomes },
          sessionKey: body.sessionKey,
          config: this.config,
          masterPath,
          masterTex: masterLatex,
          revision: snapshot.version,
        });
        this.jobs.set(jobId, resultRecord);
        if (entry.evidenceScope && entry.scopeFields) {
          carryChatEvidence(this.registry, entry.evidenceScope, chatEvidenceScope({ ...entry.scopeFields, folderSlug: resolvedSlug }));
        }

        return {
          ok: true,
          result: resultRecord,
          ...(remainingConfirmToken ? {
            remainingConfirmToken,
            remainingOverflowEditable,
            remainingShortenTargets,
          } : {}),
        };
      } catch (error) {
        if (!published) {
          if (remainingConfirmToken) discardPendingEdit(this.registry, { token: remainingConfirmToken, sessionKey: body.sessionKey });
          await snapshot?.rollback();
          await baseline?.rollback();
        }
        throw error;
      }
    });
  }
}

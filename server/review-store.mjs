import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const RESUME_ID = /^[a-f0-9]{64}$/;
const MAX_TEX = 512 * 1024;
const MAX_PDF = 8 * 1024 * 1024;

export function reviewError(message, code = 'RESUME_REVIEW_CONFLICT', statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

export async function writeLocalRecord(filename, record) {
  const directory = path.dirname(filename);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(record) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, filename);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export function reviewFingerprint(version, bytes) {
  return createHash('sha256').update(String(version) + '\0').update(bytes).digest('hex');
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function publicCandidate(entry) {
  if (!entry) return null;
  const { id, resumeId, baseVersion, pageTarget, pageCount, mode, changeSummary, createdAt, warnings, sourceUrl, review } = entry;
  return { id, resumeId, baseVersion, pageTarget, pageCount, mode, changeSummary, createdAt, warnings, sourceUrl, review,
    pdfUrl: `/api/resumes/${resumeId}/candidate/pdf?candidateId=${id}` };
}

export function createReviewStore(dataDir) {
  const directory = path.join(dataDir, 'review-candidates');
  const writes = new Map();
  async function update(resumeId, operation) {
    const queued = (writes.get(resumeId) || Promise.resolve()).catch(() => {}).then(operation);
    writes.set(resumeId, queued);
    try { return await queued; } finally { if (writes.get(resumeId) === queued) writes.delete(resumeId); }
  }
  function filename(resumeId) {
    if (!RESUME_ID.test(resumeId)) throw reviewError('The resume is unavailable.', 'RESUME_REVIEW_NOT_FOUND', 404);
    return path.join(directory, `${resumeId}.json`);
  }

  async function read(resumeId) {
    try {
      const entry = JSON.parse(await fs.readFile(filename(resumeId), 'utf8'));
      if (entry?.resumeId !== resumeId || typeof entry.id !== 'string') throw new Error('Invalid review record');
      return entry;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.statusCode) throw error;
      throw reviewError('The saved preview could not be read.', 'RESUME_REVIEW_UNAVAILABLE', 500);
    }
  }

  async function stage(resumeId, { baseVersion, baseFingerprint, pageTarget, rendered, mode,
    changeSummary = [], warnings = [], candidateId, replacesId, sourceUrl = '', evidenceHash = '', review = null, basePageTarget, applied,
    matchedKeywords, missingKeywords, jobDescription, jobHash, companyName, jobTitle,
  }) {
    const { latex, pdf, logSummary, experience } = rendered;
    if (typeof latex !== 'string' || Buffer.byteLength(latex) > MAX_TEX ||
        !Buffer.isBuffer(pdf) || pdf.length > MAX_PDF || pdf.subarray(0, 5).toString('ascii') !== '%PDF-' ||
        !Number.isSafeInteger(logSummary?.pageCount) || logSummary.pageCount < 1) {
      throw reviewError('The renderer did not return a valid preview.', 'RESUME_REVIEW_INVALID', 422);
    }
    const entry = {
      id: candidateId || randomUUID(), resumeId, baseVersion, baseFingerprint, pageTarget,
      pageCount: logSummary.pageCount, mode, changeSummary, warnings, createdAt: new Date().toISOString(),
      sourceUrl, evidenceHash, review, basePageTarget,
      ...(Array.isArray(matchedKeywords) && { matchedKeywords }),
      ...(Array.isArray(missingKeywords) && { missingKeywords }),
      ...(typeof jobDescription === 'string' && jobDescription && { jobDescription }),
      ...(typeof jobHash === 'string' && jobHash && { jobHash }),
      ...(typeof companyName === 'string' && companyName && { companyName }),
      ...(typeof jobTitle === 'string' && jobTitle && { jobTitle }),
      latex, latexHash: digest(latex), pdf: pdf.toString('base64'), pdfHash: digest(pdf), logSummary, experience,
    };
    if (applied) {
      const { id, targetKey, text, formattedText, wordingMode, masterFingerprint, masterFilename } = applied;
      entry.applied = { id, targetKey, text, formattedText, wordingMode, masterFingerprint, masterFilename };
    }
    return update(resumeId, async () => {
      const current = await read(resumeId);
      if (current?.id === candidateId && candidateId) return publicCandidate(current);
      if (current && current.id !== replacesId) {
        throw reviewError('Review or discard the current candidate before creating another.', 'RESUME_REVIEW_EXISTS');
      }
      await writeLocalRecord(filename(resumeId), entry);
      return publicCandidate(entry);
    });
  }

  async function remove(resumeId, id) {
    return update(resumeId, async () => {
      const entry = await read(resumeId);
      if (!entry) return;
      if (entry.id !== id) throw reviewError('This candidate has been replaced. Open the latest preview.');
      await fs.rm(filename(resumeId), { force: true });
    });
  }

  function use(resumeId, operation) {
    return update(resumeId, async () => operation(await read(resumeId), () => fs.rm(filename(resumeId), { force: true })));
  }

  function rendered(entry) {
    const pdf = Buffer.from(entry.pdf, 'base64');
    if (entry.latexHash !== undefined || entry.review?.kind === 'job-gaps') {
      if (typeof entry.latex !== 'string' || digest(entry.latex) !== entry.latexHash) {
        throw reviewError('The saved source preview is damaged. Render your changes again.', 'RESUME_REVIEW_INVALID', 422);
      }
    }
    if (pdf.length > MAX_PDF || digest(pdf) !== entry.pdfHash) {
      throw reviewError('The saved PDF preview is damaged. Render your changes again.', 'RESUME_REVIEW_INVALID', 422);
    }
    return { pdf, latex: entry.latex, logSummary: entry.logSummary, experience: entry.experience };
  }

  return { read, stage, remove, use, rendered };
}

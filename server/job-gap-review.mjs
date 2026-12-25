import { createHash } from 'node:crypto';
import { findJobGaps } from './job-gap-rules.mjs';
import { resumeGapTargets, applyGapChanges } from './resume-gap-targets.mjs';
import { reviewError } from './review-store.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const invalid = (message) => reviewError(message, 'INVALID_JOB_GAP_REVIEW', 400);
const archivedJob = ({ companyName, jobTitle, sourceUrl, jobDescription, masterUsed }) =>
  hash(JSON.stringify([companyName, jobTitle, sourceUrl, jobDescription, masterUsed]));

export function gapReviewStale(review, details) {
  return review?.kind === 'job-gaps' && (!details || review.archiveHash !== archivedJob(details) ||
    !Number.isSafeInteger(review.expiresAt) || review.expiresAt <= Date.now());
}

// The active job may be edited in the panel. Bind the review to both that text
// and the archive as it stood at scan time. Never save comparison excerpts.
export function analyzeJobGaps(base, details, { jobDescription, pageTarget, action, scanId, changes }) {
  if (typeof jobDescription !== 'string' || !jobDescription.trim() || jobDescription.length > 64_000) {
    throw invalid('Provide a job description of up to 64,000 characters.');
  }
  if (pageTarget !== details.pageTarget) throw reviewError('The page target changed. Check the latest draft.', 'RESUME_VERSION_CONFLICT');
  const jd = jobDescription.trim();
  const { latex, usage } = base.unwrapped;
  const targets = resumeGapTargets(latex, base.fingerprint, usage);
  const byId = new Map(targets.map((target) => [target.id, target]));
  const gaps = findJobGaps(jd, targets).map((gap) => {
    const { label, text, kind, softened } = byId.get(gap.id);
    return { ...gap, label, text, kind, softened };
  });
  const jobHash = hash(jd);
  const archiveHash = archivedJob(details);
  const current = hash(JSON.stringify([base.item.id, base.fingerprint, pageTarget, jobHash, archiveHash, gaps]));
  if (action === 'scan') return { scanId: current, gaps, hasTargets: targets.length > 0 };

  if (scanId !== current) throw reviewError('The job or draft changed. Review the latest suggestions.', 'RESUME_VERSION_CONFLICT');
  if (!Array.isArray(changes) || !changes.length || changes.length > gaps.length) {
    throw invalid('Select at least one suggestion to preview.');
  }
  const allowed = new Set(gaps.map(({ id }) => id));
  const selected = changes.map((change) => {
    if (!allowed.delete(change?.id) || !['hide', 'soften'].includes(change.action)) {
      throw invalid('Choose one action per suggestion from this review.');
    }
    return { id: change.id, action: change.action };
  });
  return {
    ...applyGapChanges(latex, targets, selected),
    review: { kind: 'job-gaps', jobHash, archiveHash, expiresAt: Date.now() + 15 * 60_000, zh: /\p{Script=Han}/u.test(jd) },
  };
}

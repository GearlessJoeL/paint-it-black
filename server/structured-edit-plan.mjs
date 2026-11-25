import { createHash } from 'node:crypto';
import { applyStructuredEdits, describeStructuredEditDocument } from './structured-edit-document.mjs';
import { equivalentEditClaim, evaluateVerifiedEdit, prepareVerifiedEdit } from './structured-edit-evidence.mjs';
import { issueExperienceToken, structuredExperienceTargets } from './structured-edit-experiences.mjs';
import { isResumeOverviewSection } from './latex-slots.mjs';

const MAX_THREADS = 64;
const MAX_USER_TURNS = 10;
const MAX_OPERATIONS = 6;
const ID = /^[a-z0-9_-]{8,100}$/i;
const sessionsByRegistry = new WeakMap();

export function chatEvidenceScope({ workspace, master, sessionKey, folderSlug, sourceUrl, jobDescription }) {
  if (typeof sessionKey !== 'string' || !ID.test(sessionKey)) return null;
  const job = folderSlug || sourceUrl || createHash('sha256').update(jobDescription).digest('hex');
  return JSON.stringify([workspace, master, sessionKey, job]);
}

export function rememberChatMessage(registry, scope, { messageId, text }) {
  const currentId = typeof messageId === 'string' && ID.test(messageId) ? `user:${messageId}` : 'user:current';
  const current = { id: currentId, kind: 'user', text: text.slice(0, 6000) };
  if (!scope || currentId === 'user:current') return [current];
  let threads = sessionsByRegistry.get(registry);
  if (!threads) {
    threads = new Map();
    sessionsByRegistry.set(registry, threads);
  }
  const previous = threads.get(scope) || [];
  const duplicate = previous.find(({ id }) => id === currentId);
  if (duplicate && duplicate.text !== current.text) throw new Error('Resend the edited message as a new chat turn.');
  const turns = [...previous.filter(({ id }) => id !== currentId), current].slice(-MAX_USER_TURNS);
  threads.delete(scope);
  threads.set(scope, turns);
  if (threads.size > MAX_THREADS) threads.delete(threads.keys().next().value);
  return turns;
}

export function carryChatEvidence(registry, from, to) {
  const threads = sessionsByRegistry.get(registry);
  if (from && to && from !== to && threads?.has(from)) {
    const turns = threads.get(from);
    threads.delete(from);
    threads.set(to, turns);
  }
}

function safeText(value, maxLength = 600) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength) : '';
}

function roleLabel(role) {
  return [role?.organization, role?.title, role?.dates].filter(Boolean).join(' · ');
}

function normalizeLabel(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/\([^)]*\)/g, ' ').replace(/[^\p{L}\p{N}]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function stripLegalSuffix(value) {
  return value.replace(/\b(?:inc|llc|ltd|corp|corporation|co|company)\b$/g, '').trim();
}

function matchingRole(text, targets) {
  const words = ' ' + normalizeLabel(text) + ' ';
  const roles = new Set(targets.filter(({ role, roleId }) => {
    if (!roleId) return false;
    return [role?.organization, role?.title].some((raw) => {
      const name = normalizeLabel(raw);
      const short = stripLegalSuffix(name);
      return (name.length > 2 && words.includes(' ' + name + ' ')) ||
        (short.length > 2 && words.includes(' ' + short + ' '));
    });
  }).map(({ roleId }) => roleId));
  return roles.size === 1 ? [...roles][0] : null;
}

export function prepareStructuredEdit({ tex, masterTex, revisionId, userTurns, privacy }) {
  const document = describeStructuredEditDocument(tex, { revisionId });
  // Match aliases locally against complete headings before redacting anything.
  const sources = userTurns.map((turn) => ({
    ...turn,
    text: privacy.sanitizeText(turn.text),
    roleId: matchingRole(turn.text, document.targets),
  }));
  const documents = [document];
  if (masterTex !== tex) documents.push(describeStructuredEditDocument(masterTex, { revisionId: 'master' }));
  for (const [index, source] of documents.entries()) {
    for (const target of source.targets.filter(({ operation }) => operation !== 'append_bullet')) {
      sources.push({
        id: `resume:${index}:${target.id}`, kind: 'resume', roleId: target.roleId || null,
        target: privacy.sanitizeText([target.section, roleLabel(target.role)].filter(Boolean).join(' · ')),
        text: privacy.sanitizeText(target.text),
      });
    }
  }
  // Resolve local save destinations without loading the experience library.
  const savedTargets = structuredExperienceTargets(masterTex, document);
  const targets = document.targets.map((target) => ({
    id: target.id,
    operation: target.operation,
    textKind: target.textKind,
    ...(target.roleId && { roleId: target.roleId }),
    label: privacy.sanitizeText([target.section, roleLabel(target.role)].filter(Boolean).join(' · ')),
    text: privacy.sanitizeText(target.text),
  }));
  return { document, sources, savedTargets, context: { revision: document.revision, targets, sources } };
}

function outcome(operation, target, status, message) {
  return { operation, target, status, message };
}

export function resolveStructuredEdit({ tex, revisionId, prepared, payload, privacy, confirmed = false }) {
  const { document, sources } = prepared;
  const planned = payload.operations;
  if (payload.baseRevision !== document.revision || !Array.isArray(planned) ||
      planned.length < 1 || planned.length > MAX_OPERATIONS) {
    return { outcomes: [outcome('edit', 'Resume', 'rejected', 'The model did not return a usable plan for this version. Try the edit again.')] };
  }
  const targets = new Map(document.targets.map((target) => [target.id, target]));
  const approved = [];
  const outcomes = [];
  const usedTargets = new Set();
  let needsConfirm = false;

  for (const step of planned) {
    const target = targets.get(step?.targetId);
    const operation = target?.operation || 'edit';
    const label = target ? privacy.sanitizeText([target.section, roleLabel(target.role)].filter(Boolean).join(' · ')) : 'Resume';
    if (!target || step.operation !== operation) {
      outcomes.push(outcome(operation, label, 'rejected', 'Choose an editable section or bullet in the current resume.'));
      continue;
    }
    if (usedTargets.has(target.id)) {
      outcomes.push(outcome(operation, label, 'rejected', 'The plan included more than one change to this target.'));
      continue;
    }
    // Plain experience bullets can be rewritten using their own evidence. A
    // role we could not identify must never inherit facts from another role.
    const safeSources = operation === 'rewrite_bullet' && !target.roleId && !isResumeOverviewSection(target.section)
      ? sources.filter(({ id }) => id === `resume:0:${target.id}`)
      : sources;
    const verified = prepareVerifiedEdit({
      operation,
      facts: step.facts,
      sources: safeSources,
      targetRoleId: target.roleId || null,
      text: step.text,
      derivedMetric: step.derivedMetric,
      riskLevel: step.riskLevel,
      reviewReason: step.reviewReason,
    });
    if (verified.status === 'rejected') {
      outcomes.push(outcome(operation, label, 'rejected', verified.reason));
      continue;
    }
    let appliedText;
    try {
      const rendered = applyStructuredEdits(tex, { revisionId, operations: [{ operation, targetId: target.id, text: verified.text }] });
      if (rendered.latex === tex) {
        outcomes.push(outcome(operation, label, 'rejected', 'The proposed wording is already present.'));
        continue;
      }
      appliedText = rendered.applied[0].text;
    } catch {
      outcomes.push(outcome(operation, label, 'rejected', 'This template could not safely apply the proposed change.'));
      continue;
    }
    usedTargets.add(target.id);
    const isPendingReview = !confirmed && verified.status === 'needs_confirm';
    if (isPendingReview) needsConfirm = true;
    approved.push({
      step: { ...step, text: verified.text, facts: verified.facts },
      target,
      appliedText,
      reviewReason: isPendingReview ? verified.reviewReason : '',
      outcomeIndex: outcomes.length,
    });
    outcomes.push({
      ...outcome(operation, label, isPendingReview ? 'needs_confirm' : 'applied',
        isPendingReview ? verified.reviewReason : 'Applied to this version.'),
      text: privacy.sanitizeText(appliedText),
    });
  }
  if (!approved.length) return { outcomes };
  const editOperations = approved.map(({ step }) => ({
    operation: step.operation, targetId: step.targetId, text: step.text,
  }));
  let latex;
  try {
    ({ latex } = applyStructuredEdits(tex, { revisionId, operations: editOperations }));
  } catch {
    return { outcomes: rejectUncommittedEdits(outcomes, 'These changes overlap in the template. Try applying them separately.') };
  }
  if (!needsConfirm) {
    return { latex, outcomes, approved };
  }
  const pendingOutcomes = outcomes.map((entry) => entry.status === 'applied'
    ? { ...entry, status: 'needs_confirm', message: 'Ready to apply with your confirmation.' }
    : entry);
  return {
    outcomes: pendingOutcomes,
    pending: {
      latex,
      operations: editOperations,
      approved,
      outcomes: pendingOutcomes,
    },
  };
}

export function offerSavedExperiences({ registry, prepared, plan, sessionKey, config, masterPath, masterTex, revision }) {
  const outcomes = plan.outcomes.slice();
  const userSources = new Map(prepared.sources.filter(({ kind }) => kind === 'user').map((source) => [source.id, source]));
  for (const { step, target, appliedText, outcomeIndex } of plan.approved) {
    const targetKey = prepared.savedTargets.find(({ targetId }) => targetId === target.id)?.targetKey;
    if (!targetKey) continue;
    const evidence = { operation: step.operation, targetRoleId: target.roleId || null };
    const userClaims = step.facts.flatMap((fact) => {
      const source = userSources.get(fact.sourceId);
      const position = appliedText.indexOf(fact.claim);
      if (!source || position < 0 || /PBPRIVATE/i.test(fact.claim) ||
          evaluateVerifiedEdit({ ...evidence, facts: [fact], sources: [source], text: fact.claim }).status === 'rejected') return [];
      return [{ fact, position }];
    }).sort((a, b) => a.position - b.position);
    if (!userClaims.length) continue;
    const facts = userClaims.map(({ fact }) => fact);
    let text = appliedText;
    if (facts.length !== step.facts.length) {
      text = '';
      for (const { claim } of facts) text += (text ? (/[.!?;。！？；]$/u.test(text) ? ' ' : '; ') : '') + claim;
    }
    if (/PBPRIVATE/i.test(text) ||
        evaluateVerifiedEdit({ ...evidence, facts, sources: [...userSources.values()], text }).status === 'rejected') continue;
    const token = issueExperienceToken(registry, {
      sessionKey, config, masterPath, masterTex, targetKey, text, revision,
    });
    if (token) {
      outcomes[outcomeIndex] = {
        ...outcomes[outcomeIndex], saveExperience: token,
        ...(text !== appliedText && { saveExperienceText: text }),
      };
    }
  }
  return outcomes;
}

export function rejectUncommittedEdits(outcomes, message) {
  return outcomes.map((entry) => (entry.status === 'applied' || entry.status === 'needs_confirm')
    ? { ...entry, status: 'rejected', message } : entry);
}

export function preserveLayoutEdit(original, retry) {
  const base = original?.pending || original;
  const next = retry?.pending || retry;
  if (!base?.latex || !next?.latex || next.latex === base.latex ||
      next.outcomes.some(({ status }) => status !== 'applied' && status !== 'needs_confirm')) {
    return null;
  }
  const previous = new Map(base.approved.map((entry) => [entry.target.id, entry]));
  for (const { step, target, appliedText } of next.approved) {
    const initialEntry = previous.get(target.id);
    if (!initialEntry) {
      const ownSource = `resume:0:${target.id}`;
      if (step.operation !== 'rewrite_bullet' || appliedText.length >= target.text.length ||
          !step.facts.every(({ sourceId }) => sourceId === ownSource) ||
          !equivalentEditClaim(target.text, appliedText)) return null;
      continue;
    }
    const initial = initialEntry.step;
    const remaining = step.facts.slice();
    for (const fact of initial.facts) {
      const index = remaining.findIndex(({ sourceId, claim }) => sourceId === fact.sourceId && equivalentEditClaim(fact.claim, claim));
      if (index < 0) return null;
      remaining.splice(index, 1);
    }
    if (remaining.length) return null;
    previous.delete(target.id);
  }
  if (previous.size) return null;
  const rejected = base.outcomes.filter(({ status }) => status !== 'applied' && status !== 'needs_confirm');
  const requiresConfirmation = Boolean(
    original?.pending || retry?.pending || next.outcomes.some(({ status }) => status === 'needs_confirm'),
  );
  if (!requiresConfirmation) {
    return { ...next, outcomes: [...next.outcomes, ...rejected] };
  }
  const prevReasonByTarget = new Map(base.approved.map((entry) => [entry.target.id, entry.reviewReason]));
  const outcomes = next.approved.map((entry, idx) => {
    const baseOutcome = next.outcomes[idx];
    const message = entry.reviewReason || prevReasonByTarget.get(entry.target.id) || baseOutcome?.message ||
      'Shortened to fit one page. Ready to apply with your confirmation.';
    return { ...baseOutcome, status: 'needs_confirm', message };
  });
  const allOutcomes = [...outcomes, ...rejected];
  return {
    outcomes: allOutcomes,
    pending: {
      latex: next.latex,
      operations: next.approved.map(({ step }) => ({
        operation: step.operation, targetId: step.targetId, text: step.text,
      })),
      approved: next.approved,
      outcomes: allOutcomes,
    },
  };
}

export function clarificationOutcome(payload, privacy) {
  const reply = privacy.sanitizeText(safeText(payload.reply) || 'Which section or previously stated fact should I use?');
  const rawChoices = Array.isArray(payload.choices) ? payload.choices.slice(0, 4) : [];
  const choices = rawChoices.flatMap((choice) => {
    const label = safeText(choice?.label, 100);
    const text = safeText(choice?.text);
    return label && text ? [{ label: privacy.sanitizeText(label), text: privacy.sanitizeText(text) }] : [];
  });
  return { reply, outcomes: [{ ...outcome('edit', 'Resume', 'needs_clarification', reply), choices }] };
}

import { createHash } from 'node:crypto';
import { isExperienceEditInstruction } from '../extension/shared/experience-wording.js';
import { applyStructuredEdits, describeStructuredEditDocument } from './structured-edit-document.mjs';
import { equivalentEditClaim, equivalentRoutineEditClaim, evaluateVerifiedEdit, prepareVerifiedEdit } from './structured-edit-evidence.mjs';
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

const employerLocation = /(?:\bat\s+|\bjoined\s+|\b(?:work(?:ed|ing)?|employed)\s+(?:for|by)\s+|(?:我)?(?:在|入职|就职于|供职于))([^,，;；:：]+)/iu;

function matchingRoles(text, targets) {
  // "At A, I built tools for B" identifies A as the employer even when B also has a heading.
  const location = text.match(employerLocation);
  const words = ' ' + normalizeLabel(location?.[1] || text)
    .replace(/(\p{Script=Han})(?=[\p{Script=Latin}\d])|([\p{Script=Latin}\d])(?=\p{Script=Han})/gu, '$1$2 ') + ' ';
  return new Set(targets.filter(({ role, roleId }) => {
    if (!roleId) return false;
    return [role?.organization, role?.title].some((raw) => {
      const name = normalizeLabel(raw);
      const short = stripLegalSuffix(name);
      return [name, short].some((alias) => alias.length > 2 &&
        (location ? words.startsWith(' ' + alias + ' ') : words.includes(' ' + alias + ' ')));
    });
  }).map(({ roleId }) => roleId));
}

const sentenceSegments = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const continuation = /\b(?:correction|correcting|misspoke|meant to say|actually|earlier (?:number|figure)|same (?:role|job|company)|in that role)\b|^(?:(?:i|we)\s+also\b|in addition[,，])|(?:上次|刚才|刚刚|之前)(?:说错|那句|那条)|(?:更正|纠正)一下|同一(?:岗位|公司)|^我还/iu;
const employerCue = /(?:^|[,;.!?，。；]\s*)(?:at\s+|(?:我)?在)|\b(?:joined|left|work(?:ed|ing)? (?:at|for)|employed (?:at|by)|(?:new|other|previous) employer)\b|(?:入职|就职于|供职于|任职于|离开|在.{1,35}(?:公司|任职|工作))/iu;

function namesEmployer(text) {
  return employerCue.test(text) || /\b[Aa]t\s+\p{Lu}[\p{L}-]+/u.test(text);
}

function scopedUserEvidence(userTurns, targets, privacy) {
  let previousRole = null;
  const sources = [];
  for (const turn of userTurns) {
    const segments = [...sentenceSegments.segment(turn.text)].flatMap(({ segment }) =>
      segment.split(/[;；\n]|(?:\band|\bbut|\bthen|[,，])\s*(?=(?:while\s+)?at\s+|在)|(?=\bjoined\s|入职|就职于|供职于)/iu))
      .map((part) => part.trim()).filter(Boolean);
    // Across messages only carry an explicit continuation. A new fact may belong to an
    // employer the resume hasn't listed yet. Within a message, fragments can continue a role.
    let roleId = continuation.test(turn.text) && !namesEmployer(turn.text) ? previousRole : null;
    let unresolvedEmployer = false;
    const passages = segments.map((part) => {
      const matches = matchingRoles(part, targets);
      if (matches.size || namesEmployer(part)) {
        roleId = matches.size === 1 ? [...matches][0] : null;
        if (!roleId) unresolvedEmployer = true;
      }
      return { roleId, text: privacy.sanitizeText(part) };
    });
    const roles = new Set(passages.map((part) => part.roleId));
    // Also support "I did X. Add that under <company>" when the message has a single destination.
    if (!unresolvedEmployer) roles.delete(null);
    previousRole = roleId;
    const source = {
      ...turn, text: privacy.sanitizeText(turn.text),
      roleId: roles.size === 1 ? roleId : null,
      ...(roles.size > 1 && { rolePassages: passages }),
    };
    const previous = sources.at(-1);
    if (previous && !previous.roleId && !previous.rolePassages && source.roleId && !/[?？]/u.test(turn.text)) {
      const answer = normalizeLabel(turn.text);
      const namesRole = targets.some(({ roleId, role }) => roleId === source.roleId &&
        [role.organization, role.title].some((name) => normalizeLabel(name) === answer));
      if (namesRole || /^(?:put|place|add|use)\s+(?:that|this|it)\s+(?:under|at|in|for)\b|^(?:把)?(?:这条|这段|刚才那条)(?:经历)?(?:放|加|写)(?:在|到)/iu.test(turn.text)) {
        previous.roleId = source.roleId;
      }
    }
    sources.push(source);
  }
  return sources;
}

function normalizeForDedup(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/\s+/g, ' ').replace(/[.!?。！？]+$/u, '').trim();
}

export function findExistingBullet(document, target, text) {
  const key = normalizeForDedup(text);
  return document.targets.find((item) => item.operation === 'rewrite_bullet' &&
    item.section === target.section && item.roleId === target.roleId && normalizeForDedup(item.text) === key);
}

function summarizeSourceQuotes(facts, privacy) {
  const quotes = [];
  const seen = new Set();
  for (const fact of Array.isArray(facts) ? facts : []) {
    const q = typeof fact?.quote === 'string' ? fact.quote.trim() : '';
    if (!q || seen.has(q)) continue;
    seen.add(q);
    quotes.push(q);
  }
  return privacy.sanitizeText(quotes.join(' ')).slice(0, 400);
}

export function prepareStructuredEdit({ tex, masterTex, revisionId, userTurns, privacy }) {
  const document = describeStructuredEditDocument(tex, { revisionId });
  // Match aliases locally against complete headings before redacting anything.
  const sources = scopedUserEvidence(userTurns, document.targets, privacy);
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

// These cues distinguish conversational text from a resume-ready statement without
// requiring a particular action verb, language, or set of technical terms.
const writingClauses = /[.!?;:,，。！？；：\n]\s*|\s+(?:and|then)\s+/iu;
const personalVoice = /^(?:(?:i|we)(?:\s+|['’](?:m|ve|d|ll|re)\b)|(?:my|our)\s+(?:job|role|work|experience)\b|我(?:们|們)?(?:曾|还|還|在|用|会|會|是|负责|負責|做|帮|幫|设计|設計|维护|維護|参与|參與|通过|通過|主要))/iu;
const firstPersonRequest = /\b(?:use|using|keep|in)\s+(?:the\s+)?first[- ]person\b|(?:用|保留|保持|使用)第一人[称稱]/iu;
const rejectFirstPerson = /\b(?:avoid|without|(?:do not|don['’]t|never)\s+(?:use|write in|keep))\s+(?:the\s+)?first[- ]person\b|(?:不用|别用|別用|不要(?:用|使用)?)第一人[称稱]/iu;

function containsEditingDirection(text) {
  return text.split(writingClauses).some(isExperienceEditInstruction);
}

function usesPersonalVoice(text, role) {
  const employerPrefix = role?.organization && 'at ' + role.organization.toLowerCase() + ' ';
  return text.split(writingClauses).some((clause) => {
    const trimmed = clause.trimStart();
    return personalVoice.test(trimmed) || (employerPrefix && trimmed.toLowerCase().startsWith(employerPrefix) &&
      personalVoice.test(trimmed.slice(employerPrefix.length)));
  });
}

function needsResumePolish(text, { target, targets, message, verbatim }) {
  if (typeof text !== 'string') return false;
  // A user may deliberately quote an informal sentence. Only exempt those words,
  // so a trailing "add this to my resume" outside the quote is still repaired.
  const protectedPhrases = verbatim?.literals.length ? verbatim.literals :
    verbatim?.sentences.filter((sentence) => !VERBATIM_DIRECTIVE.test(sentence) && !containsEditingDirection(sentence)) || [];
  for (const phrase of protectedPhrases) {
    if (phrase) text = text.replaceAll(phrase, '');
  }
  if (containsEditingDirection(text)) return true;
  if (!usesPersonalVoice(text, target.role)) return false;
  if (rejectFirstPerson.test(message)) return true;
  if (firstPersonRequest.test(message)) return false;
  const peers = targets.filter((item) => item.operation === 'rewrite_bullet' &&
    item.section === target.section && item.roleId === target.roleId && item.textKind === target.textKind &&
    !containsEditingDirection(item.text));
  return !peers.length || peers.filter((item) => usesPersonalVoice(item.text, item.role)).length <= peers.length / 2;
}

export function resolveStructuredEdit({
  tex, revisionId, prepared, payload, privacy, confirmed = false, verbatim = null, allowRoutineRewrite = false,
}) {
  const { document, sources } = prepared;
  const planned = payload.operations;
  const currentMessage = sources.findLast((source) => source.kind === 'user')?.text || '';
  if (payload.baseRevision !== document.revision || !Array.isArray(planned) ||
      planned.length < 1 || planned.length > MAX_OPERATIONS) {
    return { outcomes: [outcome('edit', 'Resume', 'rejected', 'The model did not return a usable plan for this version. Try the edit again.')] };
  }
  const targets = new Map(document.targets.map((target) => [target.id, target]));
  const approved = [];
  const outcomes = [];
  const usedTargets = new Set();
  let needsConfirm = false;

  for (const proposedStep of planned) {
    let step = proposedStep;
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
    // When the operation is a single quoted sentence, use the user's literal
    // text and keep its original citation through the normal evidence check.
    const fact = Array.isArray(step.facts) && step.facts.length === 1 ? step.facts[0] : null;
    const literal = typeof fact?.quote === 'string' && fact.quote.trim() && verbatim?.literals.find((text) =>
      fact.quote === text || (planned.length === 1 && verbatim.literals.length === 1 &&
        (fact.quote.includes(text) || text.includes(fact.quote))));
    const literalSource = literal && fact.claim === step.text && operation !== 'add_skills' &&
      safeSources.find((source) => source.kind === 'user' && source.id === fact.sourceId && source.text === verbatim.message);
    if (literalSource) {
      step = { ...step, text: literal, facts: [{ ...fact, quote: literal, claim: literal }] };
    }
    if (operation !== 'add_skills' && needsResumePolish(step.text, {
      target, targets: document.targets, message: currentMessage, verbatim,
    })) {
      outcomes.push({
        ...outcome(operation, label, 'rejected', 'The draft still reads like a chat note. Retry to turn the experience into resume wording, or supply the exact sentence you want.'),
        kind: 'polish_needed', targetId: target.id,
      });
      continue;
    }
    const verified = prepareVerifiedEdit({
      operation,
      facts: step.facts,
      sources: safeSources,
      targetRoleId: target.roleId || null,
      text: step.text,
      derivedMetric: step.derivedMetric,
      riskLevel: step.riskLevel,
      reviewReason: step.reviewReason,
      exactUserSourceId: literalSource?.id,
      allowRoutineRewrite,
    });
    if (verified.status === 'rejected') {
      outcomes.push({
        ...outcome(operation, label, 'rejected', verified.reason),
        ...(verified.retryCitation && { kind: 'citation_needed', targetId: target.id }),
      });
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
    if (operation === 'append_bullet') {
      const duplicate = findExistingBullet(document, target, appliedText);
      if (duplicate) {
        const existingText = privacy.sanitizeText(duplicate.text);
        outcomes.push({
          ...outcome(operation, label, 'needs_clarification', 'This bullet is already in this role. Rewrite the existing bullet instead?'),
          kind: 'duplicate',
          text: existingText,
          choices: [{
            label: 'Rewrite existing bullet',
            text: `Rewrite my existing ${label} bullet ("${existingText}") instead: `,
          }],
        });
        continue;
      }
    }
    if (operation === 'rewrite_bullet' && verbatim?.literals.some((text) =>
      target.text.includes(text) && !appliedText.includes(text))) {
      outcomes.push(outcome(operation, label, 'rejected', 'Kept the original wording that you asked to preserve.'));
      continue;
    }
    usedTargets.add(target.id);
    const checkWording = verbatim && operation !== 'add_skills' &&
      step.facts.some(({ sourceId }) => safeSources.some((source) => source.id === sourceId && source.kind === 'user')) &&
      (verbatim.literals.length
        ? !verbatim.literals.some((text) => appliedText.includes(text))
        : !verbatim.sentences.includes(appliedText));
    const reviewReason = checkWording
      ? 'Check your requested exact wording against this candidate. You can edit it before applying.'
      : verified.reviewReason;
    const isPendingReview = !confirmed && (checkWording || verified.status === 'needs_confirm');
    if (isPendingReview) needsConfirm = true;
    const operationId = `op-${outcomes.length}`;
    const sourceQuote = summarizeSourceQuotes(verified.facts, privacy);
    const originalText = operation === 'rewrite_bullet' ? privacy.sanitizeText(target.text) : '';
    approved.push({
      operationId,
      step: { ...step, text: verified.text, facts: verified.facts },
      target,
      appliedText,
      sourceQuote,
      originalText,
      reviewReason: isPendingReview ? reviewReason : '',
      outcomeIndex: outcomes.length,
    });
    outcomes.push({
      ...outcome(operation, label, isPendingReview ? 'needs_confirm' : 'applied',
        isPendingReview ? reviewReason : 'Applied to this version.'),
      operationId,
      targetId: target.id,
      text: privacy.sanitizeText(appliedText),
      ...(sourceQuote && { sourceQuote }),
      ...(originalText && { originalText }),
      ...(isPendingReview && { selected: true }),
    });
  }
  if (!approved.length) return { outcomes };
  const editOperations = approved.map(({ operationId, step }) => ({
    operationId, operation: step.operation, targetId: step.targetId, text: step.text,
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
    ? { ...entry, status: 'needs_confirm', message: 'Ready to apply with your confirmation.', selected: true }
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

function remainingLayoutFacts(before, after) {
  const remaining = after.slice();
  for (const fact of before) {
    const index = remaining.findIndex(({ sourceId, quote, claim }) => sourceId === fact.sourceId &&
      quote === fact.quote && equivalentRoutineEditClaim(fact.claim, claim));
    if (index === -1) return null;
    remaining.splice(index, 1);
  }
  return remaining;
}

function existingWordingPreserved(target, facts) {
  const ownSource = `resume:0:${target.id}`;
  return facts.length && facts.every(({ sourceId }) => sourceId === ownSource) &&
    equivalentEditClaim(target.text, facts.map(({ claim }) => claim).join(' '));
}

function exactWordingPreserved(before, after, verbatim) {
  if (!verbatim) return true;
  return verbatim.literals.every((literal) => !before.includes(literal) || after.includes(literal));
}

export function preserveLayoutEdit(original, retry, verbatim = null, { keepSeparateBullet = false } = {}) {
  const base = original?.pending || original;
  const next = retry?.pending || retry;
  if (!base?.latex || !next?.latex || next.latex === base.latex ||
      next.outcomes.some(({ status }) => status !== 'applied' && status !== 'needs_confirm')) {
    return null;
  }
  const previous = new Map(base.approved.map((entry) => [entry.target.id, entry]));
  const extraRewrites = [];
  const previousByTarget = new Map();
  for (const replacement of next.approved) {
    const { step, target, appliedText } = replacement;
    const initial = previous.get(target.id);
    if (initial) {
      const remaining = remainingLayoutFacts(initial.step.facts, step.facts);
      if (!remaining || remaining.length ||
          !exactWordingPreserved(initial.appliedText, appliedText, verbatim) ||
          (verbatim && (!verbatim.literals.length || initial.reviewReason) && initial.appliedText !== appliedText)) return null;
      previous.delete(target.id);
      previousByTarget.set(target.id, initial);
    } else {
      if (step.operation !== 'rewrite_bullet' || !exactWordingPreserved(target.text, appliedText, verbatim)) return null;
      extraRewrites.push(replacement);
    }
  }

  for (const { step, target, appliedText } of extraRewrites) {
    if (appliedText.length < target.text.length && existingWordingPreserved(target, step.facts)) continue;
    // Combining the two statements is safe only within the identified role,
    // when the existing bullet and all newly requested claims are retained.
    if (keepSeparateBullet || !target.roleId) return null;
    const matched = [...previous.values()].filter((entry) => {
      if (entry.step.operation !== 'append_bullet' || entry.target.roleId !== target.roleId ||
          entry.target.section !== target.section) return false;
      const retained = remainingLayoutFacts(entry.step.facts, step.facts);
      if (!retained || !existingWordingPreserved(target, retained)) return false;
      if (!exactWordingPreserved(entry.appliedText, appliedText, verbatim)) return false;
      return !verbatim || (verbatim.literals.length && !entry.reviewReason) || appliedText.includes(entry.appliedText);
    });
    if (matched.length !== 1) return null;
    previous.delete(matched[0].target.id);
    previousByTarget.set(target.id, matched[0]);
  }
  if (previous.size) return null;
  const rejected = base.outcomes.filter(({ status }) => status !== 'applied' && status !== 'needs_confirm');
  const requiresConfirmation = Boolean(
    original?.pending || retry?.pending || next.outcomes.some(({ status }) => status === 'needs_confirm'),
  );
  if (!requiresConfirmation) {
    return { ...next, outcomes: [...next.outcomes, ...rejected] };
  }
  const outcomes = next.approved.map((entry, idx) => {
    const baseOutcome = next.outcomes[idx];
    const message = entry.reviewReason || previousByTarget.get(entry.target.id)?.reviewReason || baseOutcome?.message ||
      'Shortened to fit one page. Ready to apply with your confirmation.';
    return { ...baseOutcome, status: 'needs_confirm', message, selected: true };
  });
  const allOutcomes = [...outcomes, ...rejected];
  return {
    outcomes: allOutcomes,
    pending: {
      latex: next.latex,
      operations: next.approved.map(({ operationId, step }) => ({
        operationId, operation: step.operation, targetId: step.targetId, text: step.text,
      })),
      approved: next.approved,
      outcomes: allOutcomes,
    },
  };
}

const VERBATIM_DIRECTIVE = /\b(?:verbatim|word[- ]for[- ]word|exact (?:words?|wording|sentence|phrase|text)|exactly as (?:written|typed|quoted|provided)|(?:use|add|insert|write|quote|copy|keep)(?: this| these| the following)? exactly|keep (?:this|the) (?:original|exact) (?:wording|sentence|phrase))\b|原话|原样(?:保留|添加|写入)|逐字(?:保留|使用|添加)|不要改这句/iu;

const NEGATED_VERBATIM = /\b(?:do not|don't|don’t|never|avoid|rather than|instead of|without|no need to)\s+(?:(?:copy|use|keep|repeat|quote|retain|preserve|write|insert|add|follow|copying|using|keeping|repeating|quoting)\s+)?(?:[\p{L}'’-]+\s+){0,6}(?:verbatim|word[- ]for[- ]word|exact (?:words?|wording|sentence|phrase|text)|exactly as (?:written|typed|quoted|provided))\b|(?:别|別|不要|不用|无需|無需|不要再|不必)(?:照搬|照抄|使用|用|保留|复制|複製|按|照)?(?:我的|原有的)?(?:原话|原話|原[样樣]|逐字)/iu;

export function requestedVerbatimWording(message) {
  // Check directives outside quoted content. A user can cite a sentence about
  // transcribing something verbatim or explicitly ask us to avoid their wording.
  const quoted = /"([^"\n]+)"|“([^”\n]+)”|「([^」\n]+)」|‘([^’\n]+)’|(?:^|\s)'([^'\n]+)'(?=\s|[.,;!?]|$)/gu;
  const quotedTexts = [];
  const instructions = message.replace(quoted, (...match) => {
    quotedTexts.push(match.slice(1, 6).find(Boolean).trim());
    return '\u0000' + (quotedTexts.length - 1) + '\u0000';
  }).split(/[.;!?。！？；\n]|\bbut\b|但是|但请|但請/iu);
  const direct = instructions.filter((part) => VERBATIM_DIRECTIVE.test(part) && !NEGATED_VERBATIM.test(part));
  if (!direct.length) return null;
  // When a user asks to polish one quotation but to keep another, only the
  // quotation attached to the exact-wording instruction is protected.
  const scopedLiterals = direct.flatMap((part) =>
    [...part.matchAll(/\u0000(\d+)\u0000/gu)].map((match) => quotedTexts[Number(match[1])]));
  const literals = scopedLiterals.length ? scopedLiterals : quotedTexts;
  const sentences = message.split(/(?<=[.!?])\s+|(?<=[。！？])\s*|[\r\n]+/u).map((text) => text.trim());
  return { message, literals, sentences };
}

const LOCAL_TIGHTEN_RULES = [
  [/\bin order to\b/gi, 'to'],
  [/\bas well as\b/gi, 'and'],
  [/\bapproximately\b/gi, 'about'],
  [/\butilizing\b/gi, 'using'],
  [/\butilized\b/gi, 'used'],
  [/\butilize\b/gi, 'use'],
  [/\bAmazon DynamoDB\b/g, 'DynamoDB'],
  [/\bAWS DynamoDB\b/g, 'DynamoDB'],
  [/\bAmazon Web Services\b/g, 'AWS'],
  [/\bGoogle Cloud Platform\b/g, 'GCP'],
  [/\bKubernetes\b/g, 'K8s'],
  [/\bPostgreSQL\b/g, 'Postgres'],
  [/\bcontinuous integration(?:\s+and\s+|\/)continuous deployment\b/gi, 'CI/CD'],
  [/\bapplication programming interfaces?\b/gi, 'APIs'],
  [/\b(?:various|successfully|effectively)\s+/gi, ''],
];

export function tightenTextLocally(text) {
  const original = String(text || '').trim();
  if (!original) return original;
  let next = original;
  for (const [pattern, replacement] of LOCAL_TIGHTEN_RULES) {
    const candidate = next.replace(pattern, replacement)
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+([,.;:])/g, '$1')
      .trim();
    if (candidate.length < next.length && equivalentEditClaim(original, candidate)) {
      next = candidate;
    }
  }
  return next;
}

export function tightenPlanForOnePage({ tex, revisionId, plan, userMessage = '', privacy, allowRoutineRewrite = false }) {
  if (requestedVerbatimWording(userMessage)) return null;
  const base = plan?.pending || plan;
  if (!base?.approved?.length) return null;
  let changed = false;
  const pending = Boolean(plan.pending) || !allowRoutineRewrite;
  const nextApproved = base.approved.map((entry) => {
    if (entry.step.operation === 'add_skills') return entry;
    const positions = entry.step.facts.map((fact) => ({
      fact, start: entry.step.text.indexOf(fact.claim), tightened: tightenTextLocally(fact.claim),
    }));
    const edits = positions.filter(({ fact, tightened }) => fact.claim !== tightened).sort((a, b) => b.start - a.start);
    if (!edits.length || edits.some(({ start }) => start < 0)) return entry;
    let text = entry.step.text;
    for (const { fact, start, tightened } of edits) {
      text = text.slice(0, start) + tightened + text.slice(start + fact.claim.length);
    }
    if (!equivalentEditClaim(entry.step.text, text)) return entry;
    changed = true;
    return {
      ...entry,
      step: { ...entry.step, text, facts: positions.map(({ fact, tightened }) => ({ ...fact, claim: tightened })) },
    };
  });
  if (!changed) return null;
  const operations = nextApproved.map(({ operationId, step }) => ({
    operationId, operation: step.operation, targetId: step.targetId, text: step.text,
  }));
  let rendered;
  try {
    rendered = applyStructuredEdits(tex, { revisionId, operations });
  } catch {
    return null;
  }
  const appliedText = new Map(rendered.applied.map(({ targetId, text }) => [targetId, text]));
  const approved = nextApproved.map((entry) => ({
    ...entry,
    appliedText: appliedText.get(entry.target.id) || entry.appliedText,
  }));
  const byOpId = new Map(approved.map((entry) => [entry.operationId, entry]));
  const outcomes = base.outcomes.map((item) => {
    const entry = byOpId.get(item.operationId);
    if (!entry) return item;
    return {
      ...item,
      text: privacy.sanitizeText(entry.appliedText),
      ...(pending && {
        status: 'needs_confirm',
        message: entry.reviewReason || 'Shortened to fit one page. Review and apply.',
        selected: true,
      }),
    };
  });
  if (pending) return { outcomes, pending: { latex: rendered.latex, operations, approved, outcomes } };
  return { latex: rendered.latex, approved, outcomes };
}

export function buildShortenTargets(document, usedTargetIds, privacy, limit = 8, selected = new Set()) {
  const used = usedTargetIds instanceof Set ? usedTargetIds : new Set(usedTargetIds || []);
  return (document?.targets || [])
    .filter((target) => target.operation === 'rewrite_bullet' && !used.has(target.id) && target.text.length >= 40)
    .sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) || b.text.length - a.text.length)
    .slice(0, limit)
    .map((target) => ({
      targetId: target.id,
      section: target.section,
      roleId: target.roleId || null,
      label: privacy.sanitizeText([target.section, roleLabel(target.role)].filter(Boolean).join(' · ')),
      text: privacy.sanitizeText(target.text),
    }));
}

export function remapTargetOnDocument(document, oldTarget, originalText = '') {
  if (!document?.targets?.length || !oldTarget) return null;
  const exact = document.targets.find((t) => t.id === oldTarget.id && t.operation === oldTarget.operation);
  if (exact) return exact;
  const candidates = document.targets.filter((item) =>
    item.operation === oldTarget.operation && item.section === oldTarget.section && item.roleId === oldTarget.roleId);
  if (oldTarget.operation === 'append_bullet') return candidates.length === 1 ? candidates[0] : null;
  const key = normalizeForDedup(oldTarget.text || originalText);
  const matching = candidates.filter((item) => normalizeForDedup(item.text) === key);
  if (matching.length === 1) return matching[0];
  // New skills can still be added if the same labeled field has gained other skills.
  if (oldTarget.operation === 'add_skills') {
    const field = oldTarget.text?.match(/^([^:]+):/)?.[1];
    if (field) {
      const fields = candidates.filter((item) => item.text.match(/^([^:]+):/)?.[1] === field);
      if (fields.length === 1) return fields[0];
    } else if (candidates.length === 1 && !candidates[0].text.includes(':')) {
      return candidates[0];
    }
  }
  return null;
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

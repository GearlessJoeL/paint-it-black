import { createHash } from 'node:crypto';
import { ExperienceLibraryError } from './experience-library-error.mjs';
import { validateExperienceRewrite } from './experience-rewrite.mjs';
import { applyStructuredEdits, describeStructuredEditDocument, stripInlineMarkdown } from './structured-edit-document.mjs';
import {
  changesExperienceMeasurements, equivalentEditClaim, equivalentRoutineEditClaim, evaluateVerifiedEdit,
  hasUnsupportedChatMeasurement,
} from './structured-edit-evidence.mjs';
import { issueExperienceToken, structuredExperienceTargets } from './structured-edit-experiences.mjs';

const MAX_THREADS = 64;
const MAX_USER_TURNS = 10;
const MAX_OPERATIONS = 12;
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
    ...(target.formattedText && { formattedText: privacy.sanitizeText(target.formattedText) }),
    ...(target.bulletIds && { bulletIds: target.bulletIds }),
  }));
  return { document, sources, savedTargets, context: { revision: document.revision, targets, sources } };
}

function outcome(operation, target, status, message) {
  return { operation, target, status, message };
}

function compatiblePlanOperation(targetOperation, requestedOperation) {
  if (targetOperation === requestedOperation) return true;
  if (targetOperation === 'rewrite_bullet' && requestedOperation === 'delete_bullet') return true;
  if (targetOperation === 'append_bullet' && requestedOperation === 'reorder_bullets') return true;
  if (targetOperation === 'add_skills' && requestedOperation === 'rewrite_skills') return true;
  return false;
}

function defaultReviewMessage(operation) {
  if (operation === 'delete_bullet') return 'Review removal before applying.';
  if (operation === 'reorder_bullets') return 'Review new bullet order before applying.';
  if (operation === 'rewrite_skills') return 'Review updated skills line before applying.';
  if (operation === 'add_skills') return 'Review added skills before applying.';
  return 'Review the polished wording below and click Apply.';
}

// The style prompt is persistent and never a candidate source. Check the
// actual wording before it can enter either a preview token or a staged draft.
function verifyChatEvidence({ operation, target, appliedText, step, sources, verbatim, requireCitations }) {
  if (operation === 'delete_bullet' || operation === 'reorder_bullets') return null;
  let text = stripInlineMarkdown(appliedText);
  if (step.derivedMetric) {
    // A calculated percentage may be absent from the source. Verify the
    // cited range and arithmetic rather than trusting the proposed number.
    if (!requireCitations) {
      return evaluateVerifiedEdit({
        operation, text, facts: step.facts, sources, targetRoleId: target.roleId,
        derivedMetric: step.derivedMetric, allowRoutineRewrite: true,
      });
    }
    return { reason: 'State the measured result in chat before adding it to the resume.' };
  }
  if (hasUnsupportedChatMeasurement(text, sources, target.roleId)) {
    return { reason: 'State the measured result and the role it belongs to in chat before adding it to the resume.' };
  }
  if (!requireCitations) return null;
  if (operation === 'rewrite_bullet' && !changesExperienceMeasurements(target.text, text) &&
      equivalentRoutineEditClaim(target.text, text)) return null;

  if (operation === 'rewrite_skills') {
    // Reordering and removing existing skills need no new citations. Check
    // added terms separately, including changes to the label before a colon.
    const terms = value => value.split(/[,;:·|]/u).map(term => term.trim()).filter(Boolean);
    const previous = new Set(terms(target.text).map(term => term.toLowerCase()));
    text = terms(text).filter(term => !previous.has(term.toLowerCase())).join(', ');
    if (!text) return null;
    operation = 'add_skills';
  }
  const check = evaluateVerifiedEdit({
    operation, text, facts: step.facts, sources, targetRoleId: target.roleId,
    allowRoutineRewrite: true,
    exactUserSourceId: verbatim ? sources.findLast(source => source.kind === 'user')?.id : undefined,
  });
  if (check.status !== 'needs_confirm') return check;

  // A translation cannot pass the same-language wording comparison. Require
  // matching measurements, tools and ownership, then flag it for review.
  const han = /\p{Script=Han}/u;
  if (!step.facts.every(({ quote, claim }) => han.test(quote) !== han.test(claim))) {
    return { reason: 'I could not verify this wording. Provide the supporting fact and role in chat.' };
  }
  try {
    for (const { quote, claim } of step.facts) {
      validateExperienceRewrite({ text: quote, formatted: claim, target: target.role || {} });
    }
  } catch (error) {
    if (error instanceof ExperienceLibraryError) return { reason: error.message };
    throw error;
  }
  return check;
}

export function resolveStructuredEdit({
  tex, revisionId, prepared, payload, privacy, confirmed = false, verbatim = null, requireCitations = false,
}) {
  const { document } = prepared;
  const planned = payload.operations;
  if (payload.baseRevision !== document.revision || !Array.isArray(planned) ||
      planned.length < 1 || planned.length > MAX_OPERATIONS) {
    return { outcomes: [outcome('edit', 'Resume', 'rejected', 'The model did not return a usable plan for this version. Try the edit again.')] };
  }
  const targets = new Map(document.targets.map((target) => [target.id, target]));
  const approved = [];
  const outcomes = [];
  const usedTargets = new Set();
  const isPendingReview = !confirmed;

  for (const proposedStep of planned) {
    const step = proposedStep || {};
    const target = targets.get(step.targetId);
    const operation = typeof step.operation === 'string' ? step.operation : (target?.operation || 'edit');
    const label = target ? privacy.sanitizeText([target.section, roleLabel(target.role)].filter(Boolean).join(' · ')) : 'Resume';
    if (!target || !compatiblePlanOperation(target.operation, operation)) {
      outcomes.push(outcome(operation, label, 'rejected', 'Choose an editable section or bullet in the current resume.'));
      continue;
    }
    if (usedTargets.has(target.id)) {
      outcomes.push(outcome(operation, label, 'rejected', 'The plan included more than one change to this target.'));
      continue;
    }

    let rawText = typeof step.text === 'string' ? step.text.trim() : '';
    if (verbatim?.literals?.length === 1 && planned.length === 1 &&
        ['rewrite_bullet', 'append_bullet'].includes(operation)) {
      const exactLiteral = verbatim.literals[0];
      if (exactLiteral && !rawText.includes(exactLiteral)) {
        rawText = exactLiteral;
      }
    }
    let appliedText;
    try {
      const rendered = applyStructuredEdits(tex, {
        revisionId,
        operations: [{ operation, targetId: target.id, text: rawText }],
      });
      if (rendered.latex === tex) {
        outcomes.push(outcome(operation, label, 'rejected', 'No change was needed for this item.'));
        continue;
      }
      appliedText = rendered.applied[0].text;
    } catch (error) {
      outcomes.push(outcome(operation, label, 'rejected', error?.message || 'This template could not safely apply the proposed change.'));
      continue;
    }

    if (operation === 'append_bullet') {
      const duplicate = findExistingBullet(document, target, stripInlineMarkdown(appliedText));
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

    if (operation === 'rewrite_bullet' && verbatim?.literals.some((literal) =>
      target.text.includes(literal) && !stripInlineMarkdown(appliedText).includes(literal))) {
      outcomes.push(outcome(operation, label, 'rejected', 'Kept the original wording that you asked to preserve.'));
      continue;
    }

    const evidence = !confirmed && verifyChatEvidence({
      operation, target, appliedText, step, sources: prepared.sources, verbatim, requireCitations,
    });
    if (evidence?.reason) {
      outcomes.push(outcome(operation, label, 'rejected', evidence.reason));
      continue;
    }
    usedTargets.add(target.id);
    const operationId = `op-${outcomes.length}`;
    const sourceQuote = summarizeSourceQuotes(step.facts, privacy);
    const originalText = ['rewrite_bullet', 'delete_bullet', 'rewrite_skills'].includes(operation)
      ? privacy.sanitizeText(target.formattedText || target.text)
      : '';
    const reviewReason = evidence?.reviewReason || safeText(step.reviewReason, 240) || defaultReviewMessage(operation);
    const normalizedStep = {
      ...step,
      operation,
      targetId: target.id,
      text: operation === 'delete_bullet' ? '' : rawText,
      facts: Array.isArray(step.facts) ? step.facts : [],
    };
    approved.push({
      operationId,
      step: normalizedStep,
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
  } catch (error) {
    return { outcomes: rejectUncommittedEdits(outcomes, error?.message || 'These changes overlap in the template. Try applying them separately.') };
  }
  if (!isPendingReview) {
    return { latex, outcomes, approved };
  }
  return {
    outcomes,
    pending: {
      latex,
      operations: editOperations,
      approved,
      outcomes,
    },
  };
}

export function offerSavedExperiences({ registry, prepared, plan, sessionKey, config, masterPath, masterTex, revision }) {
  const outcomes = plan.outcomes.slice();
  for (const { step, target, appliedText, outcomeIndex } of plan.approved) {
    if (!['append_bullet', 'rewrite_bullet'].includes(step.operation)) continue;
    const targetKey = prepared.savedTargets.find(({ targetId }) => targetId === target.id)?.targetKey;
    if (!targetKey) continue;
    const plain = stripInlineMarkdown(appliedText).trim();
    if (!plain || /PBPRIVATE/i.test(plain)) continue;
    const token = issueExperienceToken(registry, {
      sessionKey, config, masterPath, masterTex, targetKey, text: plain, revision,
    });
    if (token && outcomes[outcomeIndex]) {
      outcomes[outcomeIndex] = { ...outcomes[outcomeIndex], saveExperience: token };
    }
  }
  return outcomes;
}

export function rejectUncommittedEdits(outcomes, message) {
  return outcomes.map((entry) => (entry.status === 'applied' || entry.status === 'needs_confirm')
    ? { ...entry, status: 'rejected', message } : entry);
}

function exactWordingPreserved(before, after, verbatim) {
  if (!verbatim) return true;
  const plainAfter = stripInlineMarkdown(after);
  return verbatim.literals.every((literal) => !before.includes(literal) || plainAfter.includes(literal));
}

export function preserveLayoutEdit(original, retry, verbatim = null) {
  const base = original?.pending || original;
  const next = retry?.pending || retry;
  if (!base?.latex || !next?.latex || next.latex === base.latex || !next.approved?.length ||
      next.outcomes.some(({ status }) => status !== 'applied' && status !== 'needs_confirm')) {
    return null;
  }
  if (verbatim?.literals?.length) {
    const combined = next.approved.map(({ appliedText }) => stripInlineMarkdown(appliedText)).join('\n');
    const baseCombined = base.approved.map(({ appliedText }) => stripInlineMarkdown(appliedText)).join('\n');
    if (!exactWordingPreserved(baseCombined, combined, verbatim)) return null;
  }
  const rejected = base.outcomes.filter(({ status }) => status !== 'applied' && status !== 'needs_confirm');
  const outcomes = next.approved.map((entry, idx) => {
    const baseOutcome = next.outcomes[idx];
    const message = entry.reviewReason || baseOutcome?.message ||
      'Tightened to fit one page. Review and click Apply.';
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

export function tightenPlanForOnePage({ tex, revisionId, plan, userMessage = '', privacy }) {
  if (requestedVerbatimWording(userMessage)) return null;
  const base = plan?.pending || plan;
  if (!base?.approved?.length) return null;
  let changed = false;
  const nextApproved = base.approved.map((entry) => {
    if (!['rewrite_bullet', 'append_bullet'].includes(entry.step.operation)) return entry;
    const tightened = tightenTextLocally(entry.step.text);
    if (tightened === entry.step.text) return entry;
    changed = true;
    return { ...entry, step: { ...entry.step, text: tightened } };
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
      status: 'needs_confirm',
      message: entry.reviewReason || 'Shortened to fit one page. Review and apply.',
      selected: true,
    };
  });
  return { outcomes, pending: { latex: rendered.latex, operations, approved, outcomes } };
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
  const canonicalOp = oldTarget.operation === 'delete_bullet' ? 'rewrite_bullet'
    : oldTarget.operation === 'reorder_bullets' ? 'append_bullet'
      : oldTarget.operation === 'rewrite_skills' ? 'add_skills'
        : oldTarget.operation;
  const exact = document.targets.find((t) => t.id === oldTarget.id && t.operation === canonicalOp);
  if (exact) return exact;
  const candidates = document.targets.filter((item) =>
    item.operation === canonicalOp && item.section === oldTarget.section && item.roleId === oldTarget.roleId);
  if (canonicalOp === 'append_bullet') return candidates.length === 1 ? candidates[0] : null;
  const key = normalizeForDedup(stripInlineMarkdown(oldTarget.text || originalText));
  const matching = candidates.filter((item) => normalizeForDedup(item.text) === key);
  if (matching.length === 1) return matching[0];
  // New skills can still be added if the same labeled field has gained other skills.
  if (canonicalOp === 'add_skills') {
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

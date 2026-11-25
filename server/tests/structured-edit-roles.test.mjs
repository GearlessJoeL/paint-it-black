import assert from 'node:assert/strict';
import test from 'node:test';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { prepareStructuredEdit, preserveLayoutEdit, requestedVerbatimWording, resolveStructuredEdit, tightenPlanForOnePage } from '../structured-edit-plan.mjs';

const tex = String.raw`\begin{document}
\section{Work Experience}
\resumeSubheading{Cedar Labs}{2024}{Analyst}{Remote}
\begin{itemize}
\item Reported supplier performance.
\end{itemize}
\resumeSubheading{Juniper Lab}{2023}{Coordinator}{Remote}
\begin{itemize}
\item Reviewed vendor contracts.
\end{itemize}
\end{document}`;

function conversation(...messages) {
  const userTurns = messages.map((text, index) => ({ id: 'user:' + index, kind: 'user', text }));
  const privacy = createResumePrivacy(tex);
  const prepared = prepareStructuredEdit({ tex, masterTex: tex, revisionId: 1, userTurns, privacy });
  const forRole = organization => prepared.document.targets.find(t =>
    t.operation === 'append_bullet' && t.role?.organization === organization);
  function apply(organization, quote, claim, sourceId = userTurns.at(-1).id) {
    const target = forRole(organization);
    const payload = { baseRevision: prepared.document.revision, operations: [{
      operation: 'append_bullet', targetId: target.id, text: claim, facts: [{ sourceId, quote, claim }],
    }] };
    return resolveStructuredEdit({ tex, revisionId: 1, prepared, payload, privacy }).outcomes[0];
  }
  return { apply, prepared, forRole };
}

test('a citation in a message about changing employers stays with its own role', () => {
  const { apply } = conversation('What did I do at Juniper Lab?',
    'I left Juniper Lab and joined Cedar Labs. At Cedar Labs I designed reporting dashboards. Add those dashboards.');
  const quote = 'I designed reporting dashboards.';
  assert.equal(apply('Cedar Labs', quote, 'Designed reporting dashboards.').status, 'applied');
  assert.equal(apply('Juniper Lab', quote, 'Designed reporting dashboards.').status, 'rejected');
});

test('new or ambiguous employers do not inherit the previous turn, including when a client is named', () => {
  for (const introduction of ['At Maple Clinic,', 'Actually, at Maple Clinic,', 'I left Juniper Lab and joined Maple Clinic.']) {
    const { apply } = conversation('At Juniper Lab I reviewed contracts.',
      introduction + ' I maintained a payroll dashboard.');
    assert.equal(apply('Juniper Lab', 'I maintained a payroll dashboard.', 'Maintained a payroll dashboard.').status, 'rejected');
  }
  for (const prefix of ['At Maple Clinic', 'While working at Maple Clinic', 'Previously at Maple Clinic', 'As a coordinator at Maple Clinic']) {
    const { apply } = conversation(prefix + ', I designed dashboards for Juniper Lab.');
    assert.equal(apply('Juniper Lab', 'I designed dashboards for Juniper Lab.', 'Designed dashboards for Juniper Lab.').status, 'rejected');
  }
});

test('a correction and a direct answer about placement do not require restating the fact', () => {
  const corrected = conversation('At Cedar Labs I negotiated supplier contracts.',
    'Actually, I negotiated 5 contracts.');
  assert.equal(corrected.apply('Cedar Labs', 'I negotiated 5 contracts.', 'Negotiated 5 contracts.').status, 'applied');
  const additional = conversation('At Cedar Labs I negotiated supplier contracts.', 'I also maintained a payroll dashboard.');
  assert.equal(additional.apply('Cedar Labs', 'I also maintained a payroll dashboard.', 'Maintained a payroll dashboard.').status, 'applied');
  const reply = conversation('I maintained a payroll dashboard.', 'Put that under Juniper Lab.');
  assert.equal(reply.apply('Juniper Lab', 'I maintained a payroll dashboard.', 'Maintained a payroll dashboard.', 'user:0').status, 'applied');
});

function writingPlan(message, proposedText, { baseTex = tex, quote = proposedText } = {}) {
  const privacy = createResumePrivacy(baseTex);
  const prepared = prepareStructuredEdit({
    tex: baseTex, masterTex: baseTex, revisionId: 1, privacy,
    userTurns: [{ id: 'user:note', kind: 'user', text: message }],
  });
  const target = prepared.document.targets.find((item) =>
    item.operation === 'append_bullet' && item.role.organization === 'Cedar Labs');
  const payload = { baseRevision: prepared.document.revision, operations: [{
    operation: target.operation, targetId: target.id, text: proposedText,
    facts: [{ sourceId: 'user:note', quote, claim: proposedText }],
  }] };
  return resolveStructuredEdit({
    tex: baseTex, revisionId: 1, prepared, payload, privacy, verbatim: requestedVerbatimWording(message),
  });
}

test('informal experience is evidence, while only finished resume prose can reach compilation', () => {
  const fact = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB';
  const message = 'at Cedar Labs, ' + fact + '. add this to the resume';
  for (const echoedText of [message, fact, 'Initialized resources with Terraform. Add this to my CV.']) {
    const rejected = writingPlan(message, echoedText, { quote: fact });
    assert.equal(rejected.outcomes[0].kind, 'polish_needed');
    assert.ok(rejected.outcomes[0].targetId);
    assert.equal(rejected.latex, undefined);
    assert.equal(rejected.pending, undefined);
  }
  const professional = 'Initialized new Kubernetes resources (pods and sidecars) and DynamoDB with Terraform.';
  const ready = writingPlan(message, professional, { quote: fact });
  assert.equal(ready.outcomes[0].text, professional);
  assert.equal(ready.outcomes[0].sourceQuote, fact);
  assert.ok((ready.pending || ready).latex.includes(professional));

  const finished = 'Maintained patient records.';
  const alreadyPolished = writingPlan('At Cedar Labs: ' + finished, finished);
  assert.equal(alreadyPolished.outcomes[0].status, 'applied');
  const clinical = 'Evaluated outcomes. In Phase I trials, recorded survey results.';
  assert.equal(writingPlan('At Cedar Labs: ' + clinical, clinical).outcomes[0].status, 'applied');
  const zh = '在 Cedar Labs，我负责采购。把这段经历写进简历。';
  assert.equal(writingPlan(zh, zh).outcomes[0].kind, 'polish_needed');
});

test('first-person house style and explicit quotations stay available without leaking surrounding editing instructions', () => {
  const firstPerson = 'I maintained supplier records.';
  for (const message of [
    'At Cedar Labs, ' + firstPerson + ' Write in the first person.',
    'At Cedar Labs, use this wording verbatim: "' + firstPerson + '"',
  ]) {
    const plan = writingPlan(message, firstPerson);
    assert.equal(plan.outcomes[0].text, firstPerson);
  }
  const established = tex.replace('Reported supplier performance.', 'I reported supplier performance.');
  assert.equal(writingPlan('At Cedar Labs, ' + firstPerson, firstPerson, { baseTex: established }).outcomes[0].text, firstPerson);
  const askForActionVerb = 'At Cedar Labs, ' + firstPerson + " Don't use first person.";
  assert.equal(writingPlan(askForActionVerb, firstPerson, { baseTex: established }).outcomes[0].kind, 'polish_needed');
  assert.equal(requestedVerbatimWording('Polish this. Do not use my exact wording: "' + firstPerson + '"'), null);
  assert.equal(requestedVerbatimWording('请润色，不要用我的原话：“我负责采购。”'), null);
  assert.equal(requestedVerbatimWording('Polish my note: "At Cedar Labs I maintained verbatim transcripts."'), null);
  assert.deepEqual(requestedVerbatimWording('Polish "i helped with orders", but keep "Handled refunds." verbatim.').literals,
    ['Handled refunds.']);
});

test('a layout retry can combine a requested addition with the same role without dropping the original claim', () => {
  const message = 'At Cedar Labs I designed reporting dashboards.';
  const quote = 'I designed reporting dashboards.';
  const claim = 'Designed reporting dashboards.';
  const { prepared, forRole } = conversation(message);
  const privacy = createResumePrivacy(tex);
  const append = forRole('Cedar Labs');
  const existing = prepared.document.targets.find((target) => target.operation === 'rewrite_bullet' &&
    target.roleId === append.roleId);
  const userFact = { sourceId: 'user:0', quote, claim };
  const ownFact = { sourceId: `resume:0:${existing.id}`, quote: existing.text, claim: existing.text };
  const resolve = (target, facts) => resolveStructuredEdit({
    tex, revisionId: 1, prepared, privacy, payload: {
      baseRevision: prepared.document.revision,
      operations: [{ targetId: target.id, operation: target.operation, text: facts.map(({ claim }) => claim).join(' '), facts }],
    },
  });
  const original = resolve(append, [userFact]);
  const retry = resolve(existing, [ownFact, userFact]);
  const fitted = preserveLayoutEdit(original, retry);
  assert.match(fitted.latex, /Reported supplier performance\. Designed reporting dashboards\./);
  assert.match(fitted.latex, /Reviewed vendor contracts\./);
  assert.equal(preserveLayoutEdit(original, retry, null, { keepSeparateBullet: true }), null);
  assert.equal(preserveLayoutEdit(original, resolve(existing, [userFact])), null);
});

test('local layout tightening updates the displayed wording and evidence together without adding a review step', () => {
  const original = 'Built Kubernetes services with Amazon DynamoDB.';
  const message = 'At Cedar Labs: ' + original;
  const privacy = createResumePrivacy(tex);
  const plan = writingPlan(message, original);
  assert.equal(plan.outcomes[0].status, 'applied');
  const revised = tightenPlanForOnePage({ tex, revisionId: 1, plan, userMessage: message, privacy, allowRoutineRewrite: true });
  const concise = 'Built K8s services with DynamoDB.';
  assert.equal(revised.outcomes[0].status, 'applied');
  assert.equal(revised.outcomes[0].text, concise);
  assert.equal(revised.approved[0].step.facts[0].quote, original);
  assert.equal(revised.approved[0].step.facts[0].claim, concise);
  assert.ok(revised.latex.includes(concise));
});

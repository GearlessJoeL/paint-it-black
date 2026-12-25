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

test('a conflicting list does not reject independent edits in another role', () => {
  const source = tex.replace('Reported supplier performance.', 'Reported supplier performance.\n\\item Tracked deliveries.');
  const privacy = createResumePrivacy(source);
  const prepared = prepareStructuredEdit({ tex: source, masterTex: source, revisionId: 1, userTurns: [], privacy });
  const { targets, revision } = prepared.document;
  const list = targets.find(t => t.bulletIds);
  const other = targets.find(t => t.operation === 'rewrite_bullet' && t.roleId !== list.roleId);
  const operations = [
    { operation: 'delete_bullet', targetId: list.bulletIds[0], text: '' },
    { operation: 'rewrite_bullet', targetId: other.id, text: 'Reviewed supplier contracts.' },
    { operation: 'reorder_bullets', targetId: list.id, text: [...list.bulletIds].reverse().join(',') },
  ];
  for (const confirmed of [false, true]) {
    const plan = resolveStructuredEdit({ tex: source, revisionId: 1, prepared, privacy, confirmed,
      payload: { baseRevision: revision, operations } });
    assert.deepEqual(plan.outcomes.map(o => o.status), ['rejected', confirmed ? 'applied' : 'needs_confirm', 'rejected']);
    assert.deepEqual(plan.outcomes.map(o => o.operationId), [undefined, 'op-1', undefined]);
    const result = confirmed ? plan : plan.pending;
    assert.deepEqual(result.approved.map(item => item.target.id), [other.id]);
    assert.equal(result.latex, source.replace('vendor contracts', 'supplier contracts'));
  }
});

test('user turns scope role metadata accurately for follow-ups, employer switches, and placement answers', () => {
  const switched = conversation('What did I do at Juniper Lab?',
    'I left Juniper Lab and joined Cedar Labs. At Cedar Labs I designed reporting dashboards. Add those dashboards.');
  const cedarRoleId = switched.forRole('Cedar Labs').roleId;
  const juniperRoleId = switched.forRole('Juniper Lab').roleId;
  const switchedTurn = switched.prepared.sources.find((s) => s.id === 'user:1');
  assert.equal(switchedTurn.rolePassages.at(-1).roleId, cedarRoleId);
  assert.notEqual(switchedTurn.rolePassages.at(-1).roleId, juniperRoleId);

  const corrected = conversation('At Cedar Labs I negotiated supplier contracts.',
    'Actually, I negotiated 5 contracts.');
  assert.equal(corrected.prepared.sources.find((s) => s.id === 'user:1').roleId, cedarRoleId);

  const reply = conversation('I maintained a payroll dashboard.', 'Put that under Juniper Lab.');
  assert.equal(reply.prepared.sources.find((s) => s.id === 'user:0').roleId, juniperRoleId);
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

test('structured edits route polished wording to light confirmation preview and honor explicit verbatim requests', () => {
  const fact = 'I used terrafrom to initialize new k8s resources (pods/sidecars) and dynamoDB';
  const message = 'at Cedar Labs, ' + fact + '. add this to the resume';
  const professional = 'Initialized new **Kubernetes** resources (pods and sidecars) and **DynamoDB** with **Terraform**.';
  const ready = writingPlan(message, professional, { quote: fact });
  assert.equal(ready.outcomes[0].status, 'needs_confirm');
  assert.equal(ready.outcomes[0].text, professional);
  assert.ok(ready.pending.latex.includes(String.raw`\textbf{Kubernetes}`));

  assert.equal(requestedVerbatimWording('Polish this. Do not use my exact wording: "I maintained supplier records."'), null);
  assert.equal(requestedVerbatimWording('请润色，不要用我的原话：“我负责采购。”'), null);
  assert.equal(requestedVerbatimWording('Polish my note: "At Cedar Labs I maintained verbatim transcripts."'), null);
  assert.deepEqual(requestedVerbatimWording('Polish "i helped with orders", but keep "Handled refunds." verbatim.').literals,
    ['Handled refunds.']);
});

test('layout retries and local tightening preserve user edits while producing a confirmable preview', () => {
  const message = 'At Cedar Labs I designed reporting dashboards.';
  const quote = 'I designed reporting dashboards.';
  const claim = 'Designed reporting dashboards.';
  const { prepared, forRole } = conversation(message);
  const privacy = createResumePrivacy(tex);
  const append = forRole('Cedar Labs');
  const existing = prepared.document.targets.find((target) => target.operation === 'rewrite_bullet' &&
    target.roleId === append.roleId);
  const resolve = (target, text) => resolveStructuredEdit({
    tex, revisionId: 1, prepared, privacy, payload: {
      baseRevision: prepared.document.revision,
      operations: [{ targetId: target.id, operation: target.operation, text, facts: [] }],
    },
  });
  const original = resolve(append, claim);
  const retry = resolve(existing, 'Reported supplier performance. Designed reporting dashboards.');
  const fitted = preserveLayoutEdit(original, retry);
  assert.ok(fitted.pending.latex.includes('Reported supplier performance. Designed reporting dashboards.'));
  assert.ok(fitted.pending.latex.includes('Reviewed vendor contracts.'));
  assert.equal(fitted.outcomes[0].status, 'needs_confirm');

  const verbose = 'Built Kubernetes services with Amazon DynamoDB.';
  const plan = writingPlan('At Cedar Labs: ' + verbose, verbose);
  const revised = tightenPlanForOnePage({ tex, revisionId: 1, plan, userMessage: 'At Cedar Labs: ' + verbose, privacy });
  const concise = 'Built K8s services with DynamoDB.';
  assert.equal(revised.outcomes[0].status, 'needs_confirm');
  assert.equal(revised.outcomes[0].text, concise);
  assert.ok(revised.pending.latex.includes(concise));
});

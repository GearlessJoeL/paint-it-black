import assert from 'node:assert/strict';
import test from 'node:test';
import { createResumePrivacy } from '../resume-privacy.mjs';
import { prepareStructuredEdit, resolveStructuredEdit } from '../structured-edit-plan.mjs';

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

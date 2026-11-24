import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLatexSlots } from '../latex-slots.mjs';
import { applyAuthorizedResumeEdit, applyResumeEdits } from '../resume-edits.mjs';
import { createResumePrivacy } from '../resume-privacy.mjs';

const RESUME = String.raw`
\documentclass{article}
\begin{document}
\begin{center}
\textbf{Marta Example}\\
\small{\href{mailto:marta@example.test}{marta@example.test}}
613-555-0195
\end{center}
\section{Experiencia laboral}
\textbf{Coordinadora de voluntariado} \hfill 2023--2025
\begin{itemize}
\item Coordiné 8 turnos de voluntariado.
\item Registré horas de formación cada semana.
\end{itemize}
\section{Formación}
\begin{itemize}\item Formación en gestión de proyectos.\end{itemize}
\section{Unstructured information}
\begin{itemize}\item Another locked detail.\end{itemize}
\end{document}
`;

test('common itemize bullets are editable without unlocking contact, role or qualification fields', () => {
  assert.deepEqual(extractLatexSlots(RESUME).slots.map(({ id, content }) => [id, content]), [
    ['B1', 'Coordiné 8 turnos de voluntariado.'],
    ['B2', 'Registré horas de formación cada semana.'],
  ]);
  const edit = applyResumeEdits({
    baseTex: RESUME,
    payload: { slots: [{ id: 'B1', latex: 'Organicé 8 turnos de voluntariado.' }] },
  });
  assert.equal(edit.latex, RESUME.replace('Coordiné 8 turnos', 'Organicé 8 turnos'));
});

test('only compatible text from a projected full response is applied locally', () => {
  const projectedTex = RESUME.replaceAll('marta@example.test', 'PBPRIVATE1END');
  const candidateTex = projectedTex.replaceAll('PBPRIVATE1END', 'other@example.test')
    .replace('Registré horas', 'Documenté horas').replace('gestión de proyectos', 'dirección de equipos');
  const edit = applyResumeEdits({ baseTex: RESUME, projectedTex, payload: { tailoredLatex: candidateTex } });
  assert.equal(edit.latex, RESUME.replace('Registré horas', 'Documenté horas'));
  assert.equal(edit.usedFullFallback, true);
  assert.throws(() => applyResumeEdits({
    baseTex: RESUME,
    projectedTex,
    payload: { tailoredLatex: candidateTex.replace('\\item Documenté horas de formación cada semana.', '') },
  }), /structure/);
});

test('block layout commands, unsupported metrics and model-identified skill gaps', () => {
  for (const latex of [
    String.raw`Coordiné 8 turnos de voluntariado.\newpage`,
    'Coordiné 14 turnos de voluntariado.',
    String.raw`Alcancé el 8\% de crecimiento de la participación.`,
    'Usé Salesforce para coordinar 8 turnos.',
  ]) {
    const result = applyResumeEdits({
      baseTex: RESUME,
      payload: {
        slots: [
          { id: 'B1', latex },
          { id: 'B2', latex: 'Documenté horas de formación cada semana.' },
        ],
        missingKeywords: ['Salesforce'],
      },
    });
    assert.deepEqual(result.skippedIds, ['B1']);
    assert.equal(result.appliedCount, 1);
    assert.equal(result.latex, RESUME.replace('Registré horas', 'Documenté horas'));
  }
});

test('job terminology is verified even when the model incorrectly marks a requirement as matched', () => {
  for (const term of ['NetSuite', 'CPR', 'C++']) {
    const result = applyResumeEdits({
      baseTex: RESUME,
      jobDescription: 'Applicants should have experience with ' + term + '.',
      payload: {
        slots: [
          { id: 'B1', latex: 'Coordiné 8 turnos de voluntariado usando ' + term + '.' },
          { id: 'B2', latex: 'Documenté horas de formación cada semana.' },
        ],
        missingKeywords: [],
        matchedKeywords: [term],
      },
    });
    assert.deepEqual(result.skippedIds, ['B1']);
    assert.equal(result.latex, RESUME.replace('Registré horas', 'Documenté horas'));
  }
});

test('plain summary and skills sections can reuse candidate-wide visible qualifications', () => {
  const intro = '\\section*{Highlights of Qualifications}\nCoordiné servicios comunitarios.';
  const skills = '\\section*{Technical Skills}\nPlanificación de programas comunitarios.';
  const source = RESUME.replace('\\section{Experiencia laboral}', intro + '\n' + skills + '\n\\section{Experiencia laboral}')
    .replace('Formación en gestión de proyectos.', 'Certificación en CPR.');
  const result = applyResumeEdits({
    baseTex: source,
    jobDescription: 'CPR certification is required.',
    payload: { slots: [{ id: 'SKILLS', latex: 'Planificación de programas comunitarios y certificación en CPR.' }] },
  });
  assert.equal(result.appliedCount, 1);
  assert.equal(result.latex, source.replace('Planificación de programas comunitarios.', 'Planificación de programas comunitarios y certificación en CPR.'));
});

test('explicit local corrections are scoped to the named field or structural edit', () => {
  const corrected = applyAuthorizedResumeEdit(RESUME, 'Change my email to m_new@example.test');
  assert.equal(corrected.latex, RESUME.replaceAll('marta@example.test', String.raw`m\_new@example.test`));
  assert.equal(applyAuthorizedResumeEdit(RESUME, 'Rename the Experiencia laboral section to Experiencia comunitaria').latex,
    RESUME.replace('Experiencia laboral', 'Experiencia comunitaria'));
  assert.equal(applyAuthorizedResumeEdit(RESUME, 'Remove the first bullet').latex,
    RESUME.replace('\\item Coordiné 8 turnos de voluntariado.', ''));
  assert.throws(() => applyAuthorizedResumeEdit(RESUME, 'Remove the last bullet'), /protected/);
  assert.equal(applyAuthorizedResumeEdit(RESUME, 'Change my name from Marta Example to Marta Sample').latex,
    RESUME.replace('Marta Example', 'Marta Sample'));
  assert.equal(applyAuthorizedResumeEdit(RESUME, 'Change my phone number from 613-555-0195 to 613-555-0153').latex,
    RESUME.replace('613-555-0195', '613-555-0153'));
  assert.throws(() => applyAuthorizedResumeEdit(RESUME, 'Change my name from Coordinadora de voluntariado to Marta Sample'), /contact header/);
  assert.equal(applyAuthorizedResumeEdit(RESUME, 'Write a tailored summary'), null);
});

test('explicit user facts authorize only the named target and imperatives do not authorize claims', () => {
  const update = { id: 'B1', latex: 'Coordiné 14 turnos de voluntariado con Salesforce.' };
  const input = {
    baseTex: RESUME,
    jobDescription: 'Previous use of Salesforce is required.',
    payload: { slots: [update], missingKeywords: ['Salesforce'] },
  };
  assert.equal(applyResumeEdits({ ...input, userEvidence: 'In bullet 1, I coordinated 14 shifts using Salesforce.' }).appliedCount, 1);
  for (const userEvidence of ['Add Salesforce and 14 shifts.', 'In bullet 2, I coordinated 14 shifts using Salesforce.',
    'In bullet 1, I did not use Salesforce or coordinate 14 shifts.']) {
    assert.throws(() => applyResumeEdits({ ...input, userEvidence }), /no usable resume edits/);
  }
});

test('affirmative chat can confirm exact claims for a numbered bullet', () => {
  const apply = (userEvidence, latex) => applyResumeEdits({
    baseTex: RESUME, userEvidence, jobDescription: 'Need Docker experience.', payload: { slots: [{ id: 'B1', latex }] },
  });
  const time = 'Reduced median build time from 12 to 8 minutes.';
  for (const userEvidence of [
    'Yes, on bullet 1, I reduced median build time from 12 to 8 minutes.',
    'On bullet 1, I have reduced median build time from 12 to 8 minutes.',
    'On bullet 1, I actually optimized median build time from 12 to 8 minutes.',
    'Sure, I reduced median build time from 12 to 8 minutes on bullet 1.',
  ]) {
    assert.equal(apply(userEvidence, time).appliedCount, 1, userEvidence);
  }
  assert.equal(apply('On bullet 1, I also used Docker and cut latency by 30%.',
    String.raw`Used Docker to cut latency by 30\%.`).appliedCount, 1);
  assert.equal(apply('On bullet 1, I have automated 5 inventory reports.',
    'Automated 5 inventory reports.').appliedCount, 1);
  assert.throws(() => apply('On bullet 1, I reduced median build time from 12 to 8 minutes.',
    String.raw`Reduced median build time by 33\%.`), /no usable resume edits/);
  const singleBullet = RESUME.replace('\\item Registré horas de formación cada semana.', '');
  assert.equal(applyResumeEdits({
    baseTex: singleBullet, userEvidence: 'Yes, I reduced median build time from 12 to 8 minutes.',
    payload: { slots: [{ id: 'B1', latex: time }] },
  }).appliedCount, 1);
});

test('directives, questions and hypotheticals cannot authorize claims after an affirmative opener', () => {
  for (const userEvidence of [
    'Yes, on bullet 1, add that I deployed 99 servers.',
    'On bullet 1, I did not deploy 99 servers.',
    'On bullet 1, I built 5 pipelines, add 99 servers.',
    'On bullet 1, I built 5 pipelines and plan to deploy 99 servers.',
    'On bullet 1, I built 5 pipelines if I had 99 servers.',
    'On bullet 1, I built 5 pipelines and would deploy 99 servers.',
    'On bullet 1, I deployed 99 servers?',
  ]) {
    assert.throws(() => applyResumeEdits({
      baseTex: RESUME, userEvidence, payload: { slots: [{ id: 'B1', latex: 'Deployed 99 servers.' }] },
    }), /no usable resume edits/, userEvidence);
  }
});

test('dates identify time periods and cannot select roles as chat evidence', () => {
  const baseTex = String.raw`\documentclass{article}
\begin{document}
\section{Experience}
\resumeSubheading{Central Library}{January 2024--Present}{Coordinator}{West Office}
\resumeItem{Coordinated volunteer shifts.}
\resumeSubheading{City Museum}{2025}{Coordinator}{East Office}
\resumeItem{Coordinated volunteer shifts.}
\end{document}`;
  const apply = (userEvidence, id = 'B1', latex = 'Coordinated 14 volunteer shifts.') => applyResumeEdits({
    baseTex, userEvidence, payload: { slots: [{ id, latex }] },
  });
  assert.equal(apply('Yes, at Central Library, I coordinated 14 volunteer shifts.').appliedCount, 1);
  assert.throws(() => apply('At Central Library, I coordinated 14 volunteer shifts.', 'B2'), /no usable resume edits/);
  assert.throws(() => apply('In January 2024 to Present, I coordinated 14 volunteer shifts.'), /no usable resume edits/);
  assert.throws(() => apply('In 2025, I coordinated 14 volunteer shifts.', 'B2'), /no usable resume edits/);
  assert.throws(() => apply('On bullet 1, I coordinated volunteer shifts.', 'B1', 'Coordinated 1 volunteer shift.'), /no usable resume edits/);
});

test('unit-aware claims preserve range equivalence without treating counts as multipliers', () => {
  const baseTex = RESUME.replace('Coordiné 8 turnos de voluntariado.', 'Cut processing time from 12 to 8 minutes for 2 services.');
  const edit = (latex) => applyResumeEdits({
    baseTex, payload: { slots: [{ id: 'B1', latex }] },
  });
  assert.equal(edit('Cut processing time from 12 minutes to 8 minutes for 2 services.').appliedCount, 1);
  assert.throws(() => edit('Made processing 2x faster, from 12 minutes to 8 minutes.'), /no usable resume edits/);
  assert.throws(() => edit('Cut processing time from 12 minutes to 8ms for 2 services.'), /no usable resume edits/);
});

test('an unverified title-cased job requirement is rejected even in lowercase output', () => {
  const result = applyResumeEdits({
    baseTex: RESUME,
    jobDescription: 'Candidates must have Kubernetes or Docker experience.',
    payload: {
      slots: [
        { id: 'B1', latex: 'Coordiné 8 turnos de voluntariado con kubernetes.' },
        { id: 'B2', latex: 'Documenté horas de formación cada semana.' },
      ],
      matchedKeywords: ['Kubernetes'],
    },
  });
  assert.deepEqual(result.skippedIds, ['B1']);
  assert.equal(result.changes.length, 1);
  assert.match(result.changes[0], /Experiencia laboral/);
});

test('explicit job requirements guard short, lowercase and multiword qualifications', () => {
  const cases = [
    ['Need Docker, pytest, and Go experience.', ['docker', 'pytest', 'go']],
    ['Applicants must have Git or Vue experience.', ['git', 'vue']],
    ['Experience with Spring Boot and React Native preferred.', ['spring boot', 'react native']],
    ['Required skills:\n- First Aid\n- food hygiene', ['first aid', 'food hygiene']],
    ['Evidence of municipal budgeting proficiency is required.', ['municipal budgeting']],
  ];
  for (const [jobDescription, terms] of cases) {
    for (const term of terms) {
      assert.throws(() => applyResumeEdits({
        baseTex: RESUME, jobDescription,
        payload: { slots: [{ id: 'B1', latex: `Coordiné 8 turnos de voluntariado con ${term}.` }] },
      }), /no usable resume edits/, term);
    }
  }
});

test('multiword requirements use the entire phrase and ignore location prose', () => {
  const baseTex = RESUME.replace('Coordiné 8 turnos de voluntariado.', 'Presented a React demo and organized native plant displays.');
  const jobDescription = 'You must have React Native experience. Our office is based in London.';
  const apply = (latex) => applyResumeEdits({ baseTex, jobDescription, payload: { slots: [{ id: 'B1', latex }] } });
  const original = 'Delivered a React demo and cataloged native plant displays in London.';
  assert.equal(apply(original).appliedCount, 1);
  assert.throws(() => apply('Presented a React Native demo and cataloged plant displays.'), /no usable resume edits/);
  const supported = baseTex.replace('a React demo', 'a React Native demo');
  assert.equal(applyResumeEdits({
    baseTex: supported, jobDescription, payload: { slots: [{ id: 'B1', latex: 'Delivered a React Native demo.' }] },
  }).appliedCount, 1);
});

test('private inline markers round-trip only within their original editable field', () => {
  const baseTex = RESUME.replace('Registré horas de formación cada semana.', 'Registré las horas de Marta Example.');
  const privacy = createResumePrivacy(baseTex);
  const projectedTex = privacy.projectLatex(baseTex);
  const token = extractLatexSlots(projectedTex).slots.find(({ id }) => id === 'B2').content.match(/PBPRIVATE\d+END/)[0];
  const options = { baseTex, projectedTex, restorePrivateText: privacy.restoreText };
  const result = applyResumeEdits({
    ...options, payload: { slots: [{ id: 'B2', latex: `Documenté las horas de ${token}.` }] },
  });
  assert.equal(result.latex, baseTex.replace('Registré las horas', 'Documenté las horas'));
  const full = projectedTex.replace('Registré las horas', 'Documenté las horas');
  assert.equal(applyResumeEdits({ ...options, payload: { tailoredLatex: full } }).latex, result.latex);
  for (const slot of [{ id: 'B1', latex: `Coordiné turnos para ${token}.` },
    { id: 'B2', latex: `Documenté las horas de ${token} y ${token}.` }]) {
    assert.throws(() => applyResumeEdits({ ...options, payload: { slots: [slot] } }), /no usable resume edits/);
  }
});

test('private link targets are restored for an accepted wording change', () => {
  const bullet = String.raw`Registré \href{https://www.linkedin.com/in/marta-example}{un resumen semanal}.`;
  const baseTex = RESUME.replace('Registré horas de formación cada semana.', bullet);
  const privacy = createResumePrivacy(baseTex);
  const projectedTex = privacy.projectLatex(baseTex);
  const projected = extractLatexSlots(projectedTex).slots.find(({ id }) => id === 'B2').content;
  assert.match(projected, /PBPRIVATE\d+END/);
  const result = applyResumeEdits({
    baseTex, projectedTex, restorePrivateText: privacy.restoreText,
    payload: { slots: [{ id: 'B2', latex: projected.replace('Registré', 'Documenté') }] },
  });
  assert.equal(result.latex, baseTex.replace('Registré', 'Documenté'));
});

test('ordinal edits skip skills list items and preserve their layout', () => {
  const skills = String.raw`
\section{Skills}
\begin{itemize}
\item Team communication.
\item Workshop planning.
\end{itemize}
`;
  const source = RESUME.replace('\\section{Experiencia laboral}', skills + '\\section{Experiencia laboral}');
  const result = applyAuthorizedResumeEdit(source, 'Remove the first bullet');
  assert.equal(result.latex, source.replace('\\item Coordiné 8 turnos de voluntariado.', ''));
});

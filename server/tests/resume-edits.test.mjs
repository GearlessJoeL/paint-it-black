import assert from 'node:assert/strict';
import test from 'node:test';
import { extractLatexSlots } from '../latex-slots.mjs';
import { applyAuthorizedResumeEdit, applyResumeEdits } from '../resume-edits.mjs';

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

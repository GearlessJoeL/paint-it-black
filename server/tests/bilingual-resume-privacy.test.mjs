import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DirectApiAdapter } from '../agents/api-key.mjs';
import { AgentRegistry } from '../agents/registry.mjs';
import { COMPANION_EXTENSION_ORIGIN, createCompanionServer, fetch } from './companion-http-fixture.mjs';
import { extractResumePdfText } from '../pdf-extract.mjs';

const NAME = 'Lucía Rivera';
const EMAIL = 'fixture-lucia@example.test';
const PHONE = '+1 416 555 0173';
const REFERENCE = 'Pilar Ejemplo';
const VOLUNTEER_BULLET = 'Organicé los turnos de voluntariado del centro.';
const MATERIALS_BULLET = 'Prepared bilingual welcome materials for new volunteers.';
const MASTER = String.raw`\documentclass[11pt,letterpaper]{article}
\input{glyphtounicode}
\pdfgentounicode=1
\renewcommand\labelitemi{$\bullet$}
\begin{document}
\begin{center}
\textbf{${NAME}}\par
${EMAIL}\par
${PHONE}
\end{center}
\section{Experiencia profesional}
\textbf{Centro Vecinal Aurora}\par
Coordinadora de turnos\quad 2022--2025
\begin{itemize}
\item ${VOLUNTEER_BULLET}
\item ${MATERIALS_BULLET}
\end{itemize}
% PRIVATE-BILINGUAL-EXPERIENCE
\section{Educación}
Instituto Delta, Diploma de Servicios Comunitarios
% PRIVATE-BILINGUAL-EDUCATION
\section{Certificaciones}
Certificación de Primeros Auxilios
\section{Referencias}
${REFERENCE}, Supervisora de voluntariado
\end{document}
`;

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function events(response) {
  assert.equal(response.status, 200);
  return Array.from((await response.text()).matchAll(/^event: ([^\n]+)\ndata: ([^\n]+)$/gm), ([, event, data]) => ({
    event, data: JSON.parse(data),
  }));
}

function completed(stream) {
  const result = stream.find(({ event }) => event === 'done')?.data;
  assert.ok(result, stream.find(({ event }) => event === 'error')?.data?.message || 'Missing completed draft');
  return result;
}

function readablePdfText(text) {
  // Computer Modern may extract accented characters as a separate accent and glyph.
  return text.replace(/\s*´\s*/gu, '').replaceAll('ı', 'i').normalize('NFD')
    .replace(/\p{M}/gu, '').replace(/\s+/g, ' ');
}

test('a discovered and tested backend tailors a bilingual resume without disclosing protected data', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-bilingual-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const masterPath = path.join(dir, 'resume.tex');
  await fs.writeFile(masterPath, MASTER);

  const selectedModel = 'bilingual-fixture-model';
  const generatedBullet = 'Coordiné los turnos de voluntariado del centro.';
  const editedBullet = 'Prepared bilingual materials to welcome new volunteers.';
  const requests = [];
  const replies = [
    { ok: true },
    { intent: 'generate', slots: [{ id: 'B1', latex: generatedBullet }] },
    { intent: 'edit', slots: [{ id: 'B2', latex: editedBullet }] },
    { intent: 'edit', slots: [{ id: 'B1', latex: 'Coordiné 19 voluntarios durante cada turno.' }] },
  ];
  const backendUrl = await listen(t, http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: selectedModel }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = replies[requests.length];
    requests.push({ url: req.url, ...JSON.parse(Buffer.concat(chunks)) });
    res.statusCode = reply ? 200 : 500;
    res.end(JSON.stringify(reply
      ? { choices: [{ message: { content: JSON.stringify(reply) } }] }
      : { error: 'Unexpected model request' }));
  }));
  const { server, service } = createCompanionServer({
    config: { dataDir: path.join(dir, 'data'), resumeRepoDir: dir, revisionsDir: path.join(dir, 'revisions') },
    registry: new AgentRegistry().register(new DirectApiAdapter({ env: {} })),
  });
  const companionUrl = await listen(t, server);
  const post = (endpoint, body) => fetch(companionUrl + endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: COMPANION_EXTENSION_ORIGIN },
    body: JSON.stringify(body),
  });

  const discovery = await post('/api/models/local', { baseUrl: backendUrl });
  assert.equal(discovery.status, 200);
  assert.deepEqual((await discovery.json()).models.map(({ id }) => id), [selectedModel]);
  const settings = { agentId: 'api', apiProvider: 'local', apiBaseUrl: backendUrl, model: selectedModel };
  const connection = await post('/api/test-connection', { ...settings, resume: NAME });
  assert.equal(connection.status, 200);
  assert.deepEqual(await connection.json(), { ok: true });
  assert.equal(requests[0].messages.length, 2);
  assert.match(requests[0].messages[1].content, /connection test/);

  const job = {
    ...settings, companyName: 'Neighbourhood Services', companyManual: true, jobTitle: 'Volunteer Coordinator',
    jobTitleManual: true, jobDescription: 'Coordinate volunteer schedules and greet new participants in English and Spanish.',
    sessionKey: 'bilingual-fixture-session',
  };
  const generated = completed(await events(await post('/api/tailor', job)));
  const chat = {
    ...job, folderSlug: generated.folderSlug, message: 'Make my welcome materials bullet clearer.',
    history: [{ role: 'user', text: `My details are ${NAME}, ${EMAIL} and ${PHONE}.` }],
  };
  const edited = completed(await events(await post('/api/chat', chat)));
  assert.equal(edited.pageCount, 1);
  const fetchPdf = async () => {
    const response = await fetch(companionUrl + edited.tailoredDownloadUrl);
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const pdf = await fetchPdf();
  const pdfText = readablePdfText(await extractResumePdfText(pdf));
  for (const expected of [
    NAME, EMAIL, PHONE, REFERENCE, 'Instituto Delta', 'Certificación de Primeros Auxilios', generatedBullet, editedBullet,
  ]) assert.ok(pdfText.includes(readablePdfText(expected)), `PDF is missing ${expected}`);

  const failed = await events(await post('/api/chat', { ...chat, message: 'Polish the volunteer coordination bullet.' }));
  assert.match(failed.find(({ event }) => event === 'error')?.data.message || '', /no usable resume edits|unsupported/i);
  assert.equal((await service.listRevisions(generated.folderSlug)).length, 2);
  assert.deepEqual(await fetchPdf(), pdf);
  assert.equal(await fs.readFile(masterPath, 'utf8'), MASTER);
  const saved = await fs.readFile(edited.texPath, 'utf8');
  assert.equal(saved.trim(), MASTER.replace(VOLUNTEER_BULLET, generatedBullet).replace(MATERIALS_BULLET, editedBullet).trim());

  assert.equal(requests.length, 4);
  for (const { url, model, messages } of requests) {
    assert.equal(url, '/v1/chat/completions');
    assert.equal(model, selectedModel);
    const outbound = JSON.stringify(messages);
    for (const privateText of [NAME, EMAIL, PHONE, REFERENCE, 'PRIVATE-BILINGUAL']) {
      assert.ok(!outbound.includes(privateText), `Agent request included protected fixture text: ${privateText}`);
    }
  }
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /Instituto Delta|volunteer schedules/i);
  assert.match(JSON.stringify(requests[1].messages), /Experiencia profesional/);
});

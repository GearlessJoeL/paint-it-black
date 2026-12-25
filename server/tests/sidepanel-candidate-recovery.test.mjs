import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import * as artifacts from '../../extension/resume-artifacts.js';
import { DEFAULT_SETTINGS, normalizeServerUrl } from '../../extension/settings-store.js';
import { inferencePolicyFor } from '../../extension/shared/backend-route.js';
import * as identity from '../../extension/shared/job-identity.js';
import * as sessions from '../../extension/sidepanel/job-session-store.js';
import * as positions from '../../extension/sidepanel/resume-positions.js';
import { masterContext, masterLabel } from '../../extension/shared/master-change.js';
import { reviewActivityText } from '../../extension/sidepanel/review-activity.js';

// Exercise the real Generate handler, SSE parser, and review controls without starting Chrome.
const source = await readFile(new URL('../../extension/sidepanel/sidepanel.js', import.meta.url), 'utf8');
const panel = new vm.Script(source.replace(/^import \{[^}]*\} from '[^']+';$/gm, '')
  .replace(/^init\(\);$/m, `({ state, els, handleOneClickGenerate, showJobSession,
    checkMasterSource, receiveReviewActivity, handleChatSubmit, changeCandidate, matchingJobCapture });`));
const job = { companyName: 'Paper Hill', jobTitle: 'Backend Engineer',
  jobDescription: 'Maintain the archive indexing service for Paper Hill.',
  sourceUrl: 'https://careers.example.test/jobs/14' };
const resumeId = 'a'.repeat(64);
const master = { id: 'e'.repeat(64), kind: 'master', active: true, filename: 'resume.tex', workspaceLabel: 'Current workspace' };
const item = { id: resumeId, masterId: master.id, kind: 'draft', canLoad: true, activeVersion: 1,
  workspaceLabel: master.workspaceLabel, companyName: job.companyName, jobTitle: job.jobTitle, sourceUrl: job.sourceUrl };
const draft = { ...job, resumeId, folderSlug: 'paper-hill-backend-engineer', activeVersion: 1,
  masterUsed: master.filename, pageTarget: 1, revisions: [{ version: 1, hasPdf: true, hasTex: true }] };
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const element = () => ({ value: '', classList: { toggle() {} }, querySelectorAll: () => [],
  focus() {}, append() {}, remove() {}, replaceChildren() {}, addEventListener() {}, setAttribute() {} });

function createPanel({ loaded, retry, ambiguous, navigate, replaced, conflict, missing, reconnect } = {}) {
  const requests = [];
  const saved = {};
  let chatRenderedWithDraft = false;
  const storage = { get: async () => saved, set: async (data) => Object.assign(saved, data),
    remove: async (key) => delete saved[key] };
  const candidate = { id: crypto.randomUUID(), resumeId, baseVersion: 1, pageCount: 1,
    sourceUrl: job.sourceUrl, mode: 'regenerate',
    get pdfUrl() { return `/api/resumes/${resumeId}/candidate/pdf?candidateId=${this.id}`; } };
  const context = {
    ...artifacts, ...sessions, ...identity, ...positions, DEFAULT_SETTINGS, normalizeServerUrl, inferencePolicyFor,
    reviewActivityText, masterLabel, readMasterContext: async (_, id) => masterContext([master, item], id),
    AbortController, AbortSignal, TextDecoder, TextEncoder, URL, crypto, Option: class {}, createApiModelPicker() {},
    document: { getElementById: element, createElement: element, querySelector: () => null }, window: { addEventListener() {} },
    chrome: { storage: { session: storage, local: storage } }, navigator: { locks: { request: (_, fn) => fn() } },
    writeSidebarSession: async (_, session) => { saved.session = session; },
    async companionFetch(_, path, options = {}) {
      requests.push(`${options.method || 'GET'} ${path}`);
      if (path === '/api/tailor' || path === '/api/regenerate') {
        const { runId } = JSON.parse(options.body);
        const code = 'RESUME_REVIEW_EXISTS';
        const pendingCandidate = { resumeId, id: candidate.id };
        if (retry === 'restart') return new Response(frame('run', { runId, state: 'failed', code, pendingCandidate }));
        if (retry === 'identified') return new Response(frame('error', { code, pendingCandidate }));
        if (retry) return new Response(frame('error', { code, message: 'Review the current candidate.' }) +
          frame('run', { runId, state: 'failed', code }));
        candidate.id = runId;
        if (reconnect) return new Response(frame('run', { runId, state: 'complete', candidate }));
        return new Response(frame('candidate', { candidate }) + frame('run', { runId, state: 'complete', candidate }));
      }
      if (path === '/api/resumes') {
        return Response.json({ items: [
          master,
          { ...item, id: 'f'.repeat(64), masterId: '0'.repeat(64) },
          { ...item, id: 'b'.repeat(64), jobTitle: ambiguous ? job.jobTitle : 'Frontend Engineer' },
          { ...item, id: 'c'.repeat(64), companyName: 'Acorn Press' },
          { ...item, id: 'd'.repeat(64), sourceUrl: 'https://careers.example.test/jobs/15' },
          item,
        ] });
      }
      if (path === `/api/resumes/${resumeId}`) {
        if (navigate) state.sessionToken++;
        const pending = missing ? null : { ...candidate, conflict, id: replaced ? crypto.randomUUID() : candidate.id };
        return Response.json({ kind: 'draft', resumeId, draft: { ...draft, candidate: pending } });
      }
      throw new Error(`Unexpected request ${path}`);
    },
  };
  const handlers = panel.runInNewContext(context);
  const { state, els } = handlers;
  Object.assign(context, { renderChatThread() { chatRenderedWithDraft = Boolean(state.lastResult); }, validateActiveJobCapture: async () => true,
    consumePendingSelection: async () => false, checkActiveJobTab() {}, showToast() {} });
  Object.assign(state, { sourceUrl: job.sourceUrl, jobSessionUrl: job.sourceUrl, health: {}, capture: { status: 'ready' } });
  if (loaded) Object.assign(state, { lastResult: { ...draft }, resumeId, resumeServerUrl: state.settings.serverUrl, viewingVersion: 1 });
  els.companyInput.value = job.companyName;
  els.jobTitleInput.value = job.jobTitle;
  els.jdTextarea.value = job.jobDescription;
  context.renderActiveDraftStrip();
  return { ...handlers, candidate, requests, saved, context, get chatRenderedWithDraft() { return chatRenderedWithDraft; } };
}

async function generate({ reopen, ...options } = {}) {
  const result = createPanel(options);
  const { showJobSession, handleOneClickGenerate } = result;
  if (reopen) {
    await showJobSession({ ...job, company: job.companyName, url: job.sourceUrl, isJobPage: true, extractorSource: 'json-ld' },
      { id: 1, url: job.sourceUrl, title: job.jobTitle }, { isCurrent: () => true });
    await new Promise(setImmediate);
  } else await handleOneClickGenerate();
  return result;
}

function assertReady({ state, els, candidate, saved }) {
  assert.equal(state.messages.find(({ intent }) => intent === 'error')?.text, undefined);
  assert.equal(state.resumeId, resumeId);
  assert.equal(state.resumeServerUrl, state.settings.serverUrl);
  assert.equal(state.lastResult.resumeId, resumeId);
  assert.equal(state.lastResult.activeVersion, 1);
  assert.equal(state.viewingVersion, 1);
  assert.equal(saved.session.lastResult.candidate.id, candidate.id);
  assert.equal(saved.previewSession.result.candidate.id, candidate.id);
  assert.equal(saved.previewSession.result.candidate.pdfUrl, candidate.pdfUrl);
  assert.equal(els.candidateStrip.hidden, false);
  assert.equal(els.btnApplyCandidate.disabled, false);
  assert.equal(els.btnDiscardCandidate.disabled, false);
  assert.equal(els.draftPageBadge.disabled, false);
  assert.equal(els.btnSavePdf.disabled, false);
  assert.equal(els.btnSavePdf.textContent, 'Save & Download PDF');
}

test('Generate on a previously tailored posting loads V1 and shows the candidate without publishing V2', async () => {
  const result = await generate();
  assertReady(result);
  assert.deepEqual(result.requests, ['POST /api/tailor', `POST /api/resumes/${resumeId}`]);
});

test('Generate warns when no proposed edits were applied and keeps the draft available', () => {
  const { context } = createPanel();
  const rejected = { status: 'rejected', message: 'Resume edit targets overlap.' };
  for (const [editOutcomes, label, intent] of [
    [[rejected, rejected], 'No edits applied', 'clarify'],
    [[rejected, { status: 'applied' }], 'Generated v1', 'generate'],
    [[], 'Generated v1', 'generate'],
    [undefined, 'Generated v1', 'generate'],
  ]) {
    const nodes = [];
    context.document.createElement = () => {
      const node = { ...element(), dataset: {} };
      nodes.push(node);
      return node;
    };
    context.createMessageElement({ role: 'assistant', intent: 'generate', result: draft, editOutcomes });
    const badge = nodes.find((node) => node.className === 'msg-intent');
    assert.equal(badge.textContent, label);
    assert.equal(badge.dataset.intent, intent);
    assert.ok(nodes.some((node) => node.textContent === 'Preview v1'));
  }
});

test('Regenerate on a loaded draft shows the preview without another request', async () => {
  const result = await generate({ loaded: true });
  assertReady(result);
  assert.deepEqual(result.requests, ['POST /api/regenerate']);
});

test('a completed run with only the candidate reference reloads the current preview', async () => {
  const result = await generate({ reconnect: true });
  assertReady(result);
  assert.deepEqual(result.requests, ['POST /api/tailor', `POST /api/resumes/${resumeId}`]);
});

test('a review conflict on a loaded draft fetches that draft directly', async () => {
  const result = await generate({ loaded: true, retry: true });
  assertReady(result);
  assert.deepEqual(result.requests, ['POST /api/regenerate', `POST /api/resumes/${resumeId}`]);
});

test('RESUME_REVIEW_EXISTS recovers the exact posting despite another job at the same URL', async () => {
  const result = await generate({ retry: true });
  assertReady(result);
  assert.deepEqual(result.requests, ['POST /api/tailor', 'GET /api/resumes', `POST /api/resumes/${resumeId}`]);
});

test('a pending reference from an error or persisted run resolves directly, even with multiple archives', async () => {
  for (const retry of ['identified', 'restart']) {
    const result = await generate({ retry, ambiguous: true });
    assertReady(result);
    assert.deepEqual(result.requests, ['POST /api/tailor', `POST /api/resumes/${resumeId}`]);
  }
});

test('reopening the posting recovers the same preview using only read operations', async () => {
  const result = await generate({ reopen: true });
  assertReady(result);
  assert.deepEqual(result.requests, ['GET /api/resumes', `POST /api/resumes/${resumeId}`]);
  assert.equal(result.state.messages.length, 0);
  assert.equal(result.chatRenderedWithDraft, true);
});

test('a posting without a pending preview stays in the normal Generate flow', async () => {
  const { state, els } = await generate({ reopen: true, missing: true });
  assert.equal(state.lastResult, null);
  assert.equal(els.btnGenerate.textContent, 'Generate Resume');
  assert.equal(state.messages.length, 0);
});

test('a replaced preview cannot be mistaken for the original run result', async () => {
  const { state, saved } = await generate({ replaced: true });
  assert.equal(state.lastResult, null);
  assert.equal(saved.previewSession, undefined);
  assert.match(state.messages.at(-1).text, /Resumes/);
});

test('a recovered preview with a version conflict keeps Apply disabled', async () => {
  const { state, els } = await generate({ conflict: true });
  assert.equal(state.lastResult.candidate.conflict, true);
  assert.equal(els.btnApplyCandidate.disabled, true);
  assert.equal(els.btnDiscardCandidate.disabled, false);
});

test('an ambiguous posting cannot open an arbitrary archive', async () => {
  const { state, saved, requests } = await generate({ retry: true, ambiguous: true });
  assert.deepEqual(requests, ['POST /api/tailor', 'GET /api/resumes']);
  assert.equal(state.lastResult, null);
  assert.equal(saved.previewSession, undefined);
});

test('changing jobs while the draft is loading cannot switch the new session back to the old job', async () => {
  const { state, saved, requests } = await generate({ navigate: true });
  assert.deepEqual(requests, ['POST /api/tailor', `POST /api/resumes/${resumeId}`]);
  assert.equal(state.lastResult, null);
  assert.equal(saved.previewSession, undefined);
});

const updated = { ...master, id: '2'.repeat(64), importedAt: '2026-12-19T23:45:00Z' };
const previous = { ...master, active: false, draftCount: 7, importedAt: '2026-11-25T22:57:00Z' };
function oldSession() {
  const panel = createPanel({ loaded: true });
  const { state, context, candidate } = panel;
  state.lastResult.candidate = candidate;
  state.messages = [
    { role: 'user', text: 'Previous request' },
    { role: 'assistant', text: 'Ready', result: state.lastResult, retryAction: { type: 'generate' }, confirmToken: 'old' },
  ];
  context.readMasterContext = async (_, id) => masterContext([updated, previous, item], id);
  context.showMasterChange = async () => 'switch';
  return panel;
}

test('switching masters keeps the posting and conversation, then sends a separate tailor request only on another click', async () => {
  const { state, els, saved, context, candidate, requests, handleOneClickGenerate } = oldSession();
  const original = state.lastResult;
  const key = state.sessionKey;
  const owner = state.previewOwnerId;
  await handleOneClickGenerate();
  assert.deepEqual(requests, []);
  assert.equal(state.lastResult, null);
  assert.equal(original.candidate.id, candidate.id);
  assert.notEqual(state.sessionKey, key);
  assert.notEqual(state.previewOwnerId, owner);
  assert.equal(els.candidateStrip.hidden, true);
  assert.equal(els.btnGenerate.textContent, 'Generate Resume');
  assert.equal(els.btnSwitchMaster.hidden, true);
  assert.equal(saved.session.resumeId, updated.id);
  assert.equal(saved.session.jobDescription, job.jobDescription);
  assert.equal(saved.previewSession.status, 'idle');
  assert.equal(saved.session.messages[1].text, 'Ready');
  assert.equal(saved.session.messages[1].previousMaster, true);
  for (const field of ['confirmToken', 'result', 'retryAction']) assert.equal(saved.session.messages[1][field], undefined);
  assert.match(saved.session.messages.at(-1).text, /Use updated master/);
  let request;
  context.companionFetch = async (_, path, options) => {
    request = { path, ...JSON.parse(options.body) };
    return new Response(frame('error', { message: 'Simulated stop after request.' }));
  };
  await handleOneClickGenerate();
  assert.equal(request.path, '/api/tailor');
  assert.equal(request.resumeId, updated.id);
  assert.equal(request.sourceUrl, job.sourceUrl);
  assert.equal(request.jobDescription, job.jobDescription);
  for (const field of ['folderSlug', 'baseVersion', 'replacesCandidateId']) assert.equal(field in request, false);
});

test('keeping a draft sticks for this import and Switch master can reopen it from Resumes', async () => {
  const { state, els, context, saved, candidate, checkMasterSource } = oldSession();
  state.capture = { status: 'archive', url: job.sourceUrl, tabId: 9 };
  state.jobSessionUrl = '';
  context.showMasterChange = async () => 'keep';
  await checkMasterSource();
  assert.equal(saved.session.keptForMaster, updated.id);
  assert.equal(els.btnSwitchMaster.hidden, false);
  assert.equal(state.lastResult.candidate.id, candidate.id);
  context.showMasterChange = async () => 'switch';
  assert.equal(await checkMasterSource(), true);
  assert.equal(state.resumeId, resumeId);
  await checkMasterSource({ force: true });
  assert.equal(state.capture.status, 'manual');
  assert.equal(saved.session.manualJobTabId, 9);
  assert.equal(els.jobCaptureSource.textContent, 'From Resumes');
  assert.equal(saved.session.jobSessionUrl, '');
  assert.equal(saved.session.resumeId, updated.id);
});

test('switching an archived draft on the matching tab carries forward the live posting only for that job', async () => {
  const { state, els, saved, matchingJobCapture, checkMasterSource } = oldSession();
  const url = job.sourceUrl;
  state.capture = { status: 'ready', tabId: 7, url, source: 'Structured posting', digest: 'page-digest' };
  const currentDescription = job.jobDescription + ' New description from this tab.';
  els.jdTextarea.value = currentDescription;
  assert.equal(matchingJobCapture(8, url, draft), null);
  assert.equal(matchingJobCapture(7, url, { ...draft, jobTitle: 'Product Designer' }), null);
  assert.equal(matchingJobCapture(7, url, { ...draft, sourceUrl: url + '5' }), null);
  const livePosting = matchingJobCapture(7, url, draft);
  state.capture = { status: 'archive', tabId: 7, url, livePosting };
  els.jdTextarea.value = job.jobDescription;
  state.jobSessionUrl = '';
  await checkMasterSource();
  assert.equal(state.capture.digest, 'page-digest');
  assert.equal(els.jobCaptureSource.textContent, 'Structured posting');
  assert.equal(saved.session.jobSessionUrl, url);
  assert.equal(saved.session.jobDescription, currentDescription);
});

test('changing jobs or importing another master while choosing cancels the pending switch', async () => {
  for (const navigate of [true, false]) {
    const { state, context, candidate, checkMasterSource } = oldSession();
    context.showMasterChange = async () => {
      if (navigate) state.sessionToken++;
      else context.readMasterContext = async () => ({ active: master });
      return 'switch';
    };
    assert.equal(await checkMasterSource(), false);
    assert.equal(state.resumeId, resumeId);
    assert.equal(state.lastResult.candidate.id, candidate.id);
    assert.equal(state.masterPrompt, null);
  }
});

test('completed viewer commands appear once, keep unrelated previews and stay out of provider history', async () => {
  const { context, state, saved, els, checkMasterSource, receiveReviewActivity, handleChatSubmit } = oldSession();
  context.acknowledgeReviewActivity = async () => {};
  const activity = { id: 'save', action: 'saveAs', text: 'Save as PDF · v1' };
  await receiveReviewActivity(activity);
  await receiveReviewActivity(activity);
  await receiveReviewActivity({ id: 'discard', action: 'discard', text: 'Discard preview', candidateId: 'older-preview' });
  assert.equal(saved.session.messages.filter((entry) => entry.id === 'save').length, 1);
  assert.ok(state.lastResult.candidate);
  await checkMasterSource();
  await receiveReviewActivity({ ...activity, id: 'another-save' });
  let request;
  context.streamEndpoint = async (input) => { request = input.requestBody; };
  els.chatInput.value = 'Tailor for this job';
  await handleChatSubmit({ preventDefault() {} });
  assert.equal(request.message, 'Tailor for this job');
  assert.equal(request.history.length, 0);
});

test('panel logs only successful Apply and Discard operations in the original session', async () => {
  for (const action of ['apply', 'discard']) {
    for (const outcome of ['success', 'failed', 'navigated']) {
      const { state, context, changeCandidate } = oldSession();
      context.refreshActiveResume = async () => {};
      context.autoExportPdf = async () => null;
      context.candidateAction = async () => {
        if (outcome === 'failed') throw new Error('failed');
        if (outcome === 'navigated') state.sessionToken++;
        return { draft: { ...draft, activeVersion: 2, reply: 'Updated.' }, revision: { version: 2 } };
      };
      await changeCandidate(action);
      const commands = state.messages.filter((msg) => msg.intent === 'command');
      assert.equal(commands.length, outcome === 'success' ? 1 : 0);
      if (commands.length) assert.equal(commands[0].text, action === 'apply' ? 'Apply changes · v2' : 'Discard preview');
    }
  }
});

test('Save & Download records the applied revision and waits for a completed download before logging Save As', async () => {
  const { context, changeCandidate, saved, state } = oldSession();
  context.candidateAction = async () => ({
    draft: { ...draft, activeVersion: 2, reply: 'Updated.' }, revision: { version: 2 },
  });
  context.autoExportPdf = async () => null;
  context.fetchPdf = async () => new Blob(['%PDF-1.7']);
  context.savePdfAs = async () => 17;
  let complete;
  context.onPdfSaved = (id, callback) => { if (id === 17) complete = callback; };
  await changeCandidate('apply', { download: true });
  const commands = () => Array.from(saved.session.messages.filter((m) => m.intent === 'command'), (m) => m.text);
  assert.equal(state.lastResult.activeVersion, 2);
  assert.deepEqual(commands(), ['Apply changes · v2']);
  complete();
  assert.deepEqual(commands(), ['Apply changes · v2', 'Save as PDF · v2']);
});

test('an older Companion with no draft master ID cannot label a restored draft as current', async () => {
  const { context, candidate, state, els, checkMasterSource } = oldSession();
  context.readMasterContext = async (_, id) => masterContext([updated, { ...item, masterId: undefined }], id);
  await checkMasterSource();
  assert.match(els.masterLabel.textContent, /Master unverified/);
  assert.equal(els.btnSwitchMaster.hidden, true);
  assert.equal(state.lastResult.candidate.id, candidate.id);
});

test('job gap confirmation waits for the exact preview and cannot be triggered by Save PDF', async () => {
  const { jobGapConfirmation } = await import('../../extension/sidepanel/job-gaps.js');
  const { reviewDigest } = await import('../../extension/resume-candidates.js');
  const { context, state, candidate, els, changeCandidate } = createPanel({ loaded: true });
  const jobHash = await reviewDigest(new TextEncoder().encode(job.jobDescription));
  candidate.review = { kind: 'job-gaps', jobHash, expiresAt: Date.now() + 60_000 };
  state.lastResult.candidate = candidate;
  context.jobGapConfirmation = jobGapConfirmation;
  context.refreshActiveResume = async () => {};
  context.autoExportPdf = async () => null;
  const calls = [];
  context.candidateAction = async (_, id, action, fields) => {
    calls.push({ id, action, ...fields });
    return { draft: { ...draft, activeVersion: 2, reply: 'Updated.' }, revision: { version: 2 } };
  };
  state.displayedGapPreview = { candidateId: 'different', pdfHash: 'a'.repeat(64) };
  context.renderActiveDraftStrip();
  assert.equal(els.btnApplyCandidate.disabled, true);
  assert.equal(els.btnSavePdf.textContent, 'Save v1 PDF');
  await changeCandidate('apply');
  state.displayedGapPreview.candidateId = candidate.id;
  context.renderActiveDraftStrip();
  assert.equal(els.btnApplyCandidate.disabled, false);
  await changeCandidate('apply', { download: true });
  els.jdTextarea.value += ' Job description changed.';
  await changeCandidate('apply');
  assert.deepEqual(calls, []);
  els.jdTextarea.value = job.jobDescription;
  await changeCandidate('apply');
  assert.deepEqual(calls, [{ id: resumeId, action: 'apply', candidateId: candidate.id,
    confirmJobHash: jobHash, confirmPdfHash: state.displayedGapPreview.pdfHash }]);
  assert.equal(state.lastResult.activeVersion, 2);
});

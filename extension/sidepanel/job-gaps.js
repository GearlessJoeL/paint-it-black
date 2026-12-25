import { companionFetch } from '../companion-client.js';
import { reviewDigest } from '../resume-candidates.js';
import { isZh, onLanguageChange } from '../shared/i18n.js';

const strings = {
  en: {
    title: 'Review job gaps', open: 'Review', local: 'On device', retry: 'Retry', preview: 'Preview changes',
    cancel: 'Cancel', checking: 'Checking…', rendering: 'Rendering PDF…', requirement: 'Job requirement', evidence: 'Resume text',
    keep: 'Keep', hide: 'Hide', soften: 'Soften', softened: 'Already softened', section: 'Section', bullet: 'Bullet', suggest: 'Suggested',
    note: 'Checked on this device. Hide removes the selected content from this draft. Soften uses smaller type and keeps the wording.',
    empty: 'No clear discrepancy found in comparable statements. Missing evidence is not a mismatch.',
    unsupported: 'No safely editable statements found in this layout. Check the draft manually.',
    changed: 'The job or draft changed. Check again before editing.', pending: 'Review or discard the pending changes first.',
    error: 'Could not check the draft. Reconnect or update the companion, then retry.',
    hint: 'Check the PDF before confirming. Your master and earlier revisions stay intact.',
  },
  zh: {
    title: '扬长避短', open: '查看建议', local: '本地比对', retry: '重新检查', preview: '预览改动',
    cancel: '取消', checking: '比对中…', rendering: '正在生成 PDF…', requirement: '岗位要求', evidence: '简历原文',
    keep: '保留', hide: '隐藏', soften: '弱化', softened: '已弱化', section: '整节', bullet: '单条', suggest: '建议',
    note: '仅在本机比对。隐藏会从岗位稿中移除所选内容，弱化只缩小正文字号，保留原文。',
    empty: '可比对的内容中未发现明确差距。简历没有提及的要求不算不符。',
    unsupported: '未识别到可安全编辑的内容，请手动核对简历。',
    changed: '岗位或简历有变化，请重新检查。', pending: '请先处理已有的待审修改。',
    error: '无法比对，请重新连接或更新 Companion 后重试。',
    hint: '请检查 PDF 后再确认。主简历与旧版本不受影响。',
  },
};

export async function jobGapConfirmation(candidate, jobDescription, displayed) {
  const jd = jobDescription.trim();
  const hash = await reviewDigest(new TextEncoder().encode(jd));
  const useZh = isZh() || Boolean(candidate.review.zh);
  if (!jd || candidate.review.jobHash !== hash || Date.now() >= candidate.review.expiresAt) {
    throw new Error(useZh ? '岗位描述已变化或预览已过期，请放弃后重新检查。' :
      'The description changed or this preview expired. Discard it and check again.');
  }
  if (displayed?.candidateId !== candidate.id || !displayed?.pdfHash) {
    throw new Error(useZh ? '请先打开当前 PDF 预览。' : 'Open the current PDF preview first.');
  }
  return { confirmJobHash: hash, confirmPdfHash: displayed.pdfHash };
}

async function request(scope, fields, signal, copy) {
  const { serverUrl, resumeId, draftVersion, pageTarget, jobDescription } = scope;
  const response = await companionFetch(serverUrl, '/api/resumes/' + encodeURIComponent(resumeId) + '/editor/gaps', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ version: draftVersion, pageTarget, jobDescription, ...fields }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = data?.code === 'RESUME_REVIEW_EXISTS' ? copy.pending :
      data?.code === 'RESUME_VERSION_CONFLICT' ? copy.changed : data?.error || copy.error;
    throw Object.assign(new Error(message), { code: data?.code });
  }
  return data;
}

function element(tag, text, className) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

function excerpt(text, value, within = text) {
  const el = document.createElement('dd');
  const start = text.indexOf(within) + within.indexOf(value);
  if (!value || !within.includes(value) || !text.includes(within)) el.textContent = text;
  else el.append(text.slice(0, start), element('mark', value), text.slice(start + value.length));
  return el;
}

function gapCard(gap, copy, index, change) {
  const card = document.createElement('fieldset');
  card.append(element('legend', gap.label + ' · ' + copy[gap.kind]));
  const comparison = document.createElement('dl');
  comparison.append(element('dt', copy.requirement), excerpt(gap.requirement, gap.requiredValue),
    element('dt', copy.evidence), excerpt(gap.text, gap.listedValue, gap.evidence));
  const reason = element('p', gap.reason, 'gap-reason');
  const heading = element('strong', gap.softened ? copy.softened : copy.suggest + ' ' + copy[gap.suggestion]);
  reason.prepend(heading);
  const choices = element('div', '', 'gap-choices');
  for (const action of (gap.softened ? ['keep', 'hide'] : ['keep', 'hide', 'soften'])) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'gap-' + index;
    radio.value = action;
    radio.checked = action === 'keep';
    radio.addEventListener('change', () => change(gap.id, action));
    label.append(radio, copy[action]);
    choices.append(label);
  }
  card.append(comparison, reason, choices);
  return card;
}

// Keep the comparison in this panel only. Invalidate both the timer and any
// in-flight response whenever the selected job, revision or page target changes.
export function wireJobGaps({ getScope, validateCapture, onStaged, refresh }) {
  const byId = (id) => document.getElementById(id);
  const entry = byId('btn-job-gaps');
  const dialog = byId('job-gaps-dialog');
  const items = byId('gap-items');
  const status = byId('gap-status');
  const preview = byId('gap-preview');
  const close = byId('gap-close');
  const choices = new Map();
  let current;
  let timer;

  function selected(id, action) {
    if (action === 'keep') choices.delete(id);
    else choices.set(id, action);
    preview.disabled = !choices.size;
  }

  function sync() {
    const scope = getScope();
    const key = scope ? JSON.stringify(scope) : undefined;
    if (current && key === current.key) return;
    clearTimeout(timer);
    current?.controller.abort();
    current = undefined;
    if (dialog.open) dialog.close();
    items.inert = close.disabled = false;
    items.replaceChildren();
    choices.clear();
    entry.hidden = !scope;
    if (!scope) return;
    const zh = isZh() || /\p{Script=Han}/u.test(scope.jobDescription);
    const copy = strings[zh ? 'zh' : 'en'];
    const scan = { key, scope, copy, zh, controller: new AbortController() };
    current = scan;
    entry.disabled = true;
    entry.lang = dialog.lang = zh ? 'zh-CN' : 'en';
    entry.removeAttribute('data-found');
    byId('gap-count').textContent = copy.title;
    byId('gap-open').textContent = copy.checking;
    timer = setTimeout(async () => {
      try {
        const result = await request(scope, { action: 'scan' }, AbortSignal.any([scan.controller.signal, AbortSignal.timeout(10000)]), copy);
        if (scan !== current) return;
        const count = result.gaps.length;
        scan.result = result;
        const useZh = isZh() || /\p{Script=Han}/u.test(scope.jobDescription);
        scan.copy = strings[useZh ? 'zh' : 'en'];
        byId('gap-count').textContent = scan.copy.title + (count ? ' · ' + count + (useZh ? ' 项' : '') : '');
        byId('gap-open').textContent = count ? scan.copy.open : scan.copy.local;
        entry.toggleAttribute('data-found', result.gaps.some((gap) => !gap.softened));
      } catch (error) {
        if (scan !== current) return;
        scan.error = error.message || scan.copy.error;
        byId('gap-open').textContent = scan.copy.retry;
      }
      entry.disabled = false;
    }, 350);
  }

  onLanguageChange(() => {
    if (!current || entry.hidden) return;
    const useZh = isZh() || /\p{Script=Han}/u.test(current.scope.jobDescription);
    const copy = strings[useZh ? 'zh' : 'en'];
    current.copy = copy;
    entry.lang = dialog.lang = useZh ? 'zh-CN' : 'en';
    if (current.result) {
      const count = current.result.gaps.length;
      byId('gap-count').textContent = copy.title + (count ? ' · ' + count + (useZh ? ' 项' : '') : '');
      byId('gap-open').textContent = count ? copy.open : copy.local;
    } else if (current.error) {
      byId('gap-count').textContent = copy.title;
      byId('gap-open').textContent = copy.retry;
    } else {
      byId('gap-count').textContent = copy.title;
      byId('gap-open').textContent = copy.checking;
    }
  });

  entry.addEventListener('click', () => {
    if (!current || entry.disabled) return;
    const { result, scope, copy, error } = current;
    choices.clear();
    byId('gap-title').textContent = copy.title;
    byId('gap-version').textContent = 'v' + scope.draftVersion;
    byId('gap-scope').textContent = copy.note;
    close.textContent = copy.cancel;
    preview.textContent = error ? copy.retry : copy.preview;
    preview.disabled = !error;
    preview.hidden = !error && !result.gaps.length;
    items.replaceChildren(...(result?.gaps || []).map((gap, index) => gapCard(gap, copy, index, selected)));
    status.toggleAttribute('data-error', Boolean(error));
    status.textContent = error || (result.gaps.length ? copy.hint : result.hasTargets ? copy.empty : copy.unsupported);
    dialog.showModal();
    items.scrollTop = 0;
  });

  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (current?.rendering) event.preventDefault(); });
  preview.addEventListener('click', async () => {
    const scan = current;
    if (!scan || scan.rendering || !dialog.open) return;
    if (scan.error) {
      dialog.close();
      current = undefined;
      await refresh();
      sync();
      return;
    }
    if (!choices.size) return;
    const { scope, copy, result, controller } = scan;
    const changes = Array.from(choices, ([id, action]) => ({ id, action }));
    scan.rendering = true;
    items.inert = preview.disabled = close.disabled = true;
    status.removeAttribute('data-error');
    status.textContent = copy.rendering;
    try {
      if (!await validateCapture() || scan !== current) throw new Error(copy.changed);
      const { candidate } = await request(scope, { action: 'preview', scanId: result.scanId, changes },
        AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]), copy);
      if (scan !== current) return;
      if (candidate?.review?.kind !== 'job-gaps' || candidate.resumeId !== scope.resumeId ||
          candidate.baseVersion !== scope.draftVersion || JSON.stringify(getScope()) !== scan.key) throw new Error(copy.changed);
      dialog.close();
      await onStaged(candidate);
    } catch (error) {
      if (scan !== current) return;
      status.toggleAttribute('data-error', true);
      status.textContent = error.message || copy.error;
      if (['RESUME_VERSION_CONFLICT', 'RESUME_REVIEW_EXISTS'].includes(error.code)) {
        scan.error = status.textContent;
        preview.textContent = copy.retry;
      }
      await refresh();
    } finally {
      scan.rendering = false;
      if (scan === current) {
        items.inert = close.disabled = false;
        preview.disabled = !choices.size;
      }
    }
  });
  return { sync };
}

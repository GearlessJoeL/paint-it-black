import { RESUME_TEMPLATES } from '../shared/resume-templates.js';
import { onLanguageChange, t, translateTemplateDescription } from '../shared/i18n.js';

export function createTemplatePicker({ fieldset, grid, name, count, baseLabel, baseHint }) {
  const cards = [];
  for (const template of RESUME_TEMPLATES) {
    const label = document.createElement('label');
    const description = translateTemplateDescription(template.id, template.description);
    label.title = description;
    const preview = document.createElement('img');
    preview.alt = '';
    preview.src = `../shared/template-previews/${template.id}.png`;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'resume-template';
    input.value = template.id;
    input.setAttribute('aria-description', description);
    const caption = document.createElement('span');
    caption.append(input, template.name);
    label.append(preview, caption);
    grid.append(label);
    cards.push({ template, label, input });
  }

  function selected() {
    const id = fieldset.querySelector('input:checked').value;
    return RESUME_TEMPLATES.find((template) => template.id === id);
  }
  const initialCustom = {
    name: name.textContent,
    label: baseLabel.textContent,
    hint: baseHint.textContent,
  };
  let currentFormat = null;

  function layoutFor(format) {
    if (format === 'tex') {
      return {
        name: t('setup.texLayoutName'),
        label: t('setup.texLayoutLabel'),
        hint: t('setup.texLayoutHint'),
      };
    }
    if (format === 'pdf') {
      return {
        name: t('setup.pdfLayoutName'),
        label: t('setup.pdfLayoutLabel'),
        hint: t('setup.pdfLayoutHint'),
      };
    }
    return {
      name: initialCustom.name === 'Original TeX or standard PDF' ? t('setup.templateDefaultName') : initialCustom.name,
      label: initialCustom.label === 'Keep original template and layout for TeX' ? t('setup.baseTemplateLabel') : initialCustom.label,
      hint: initialCustom.hint === 'PDFs use the standard editable layout.' ? t('setup.baseTemplateHint') : initialCustom.hint,
    };
  }

  function updateName() {
    name.textContent = selected()?.name || layoutFor(currentFormat).name;
  }

  function refreshCopy() {
    count.textContent = t('setup.templateCount', { count: RESUME_TEMPLATES.length });
    for (const { template, label, input } of cards) {
      const description = translateTemplateDescription(template.id, template.description);
      label.title = description;
      input.setAttribute('aria-description', description);
    }
    const layout = layoutFor(currentFormat);
    baseLabel.textContent = layout.label;
    baseHint.textContent = layout.hint;
    updateName();
  }

  function setFormat(format) {
    currentFormat = format || null;
    refreshCopy();
  }

  count.textContent = t('setup.templateCount', { count: RESUME_TEMPLATES.length });
  fieldset.addEventListener('change', updateName);
  onLanguageChange(refreshCopy);
  return { selected, setFormat };
}

// The uploaded PDF is a local reference. Never substitute it for the editable
// preview served by the Companion, or carry its URL over to another review.
export function createOriginalPdfLinks({ container, view, save }) {
  let url;
  function clear() {
    container.hidden = true;
    view.removeAttribute('href');
    save.removeAttribute('href');
    if (url) URL.revokeObjectURL(url);
    url = null;
  }
  function show(pdf) {
    clear();
    url = URL.createObjectURL(pdf);
    view.href = save.href = url;
    container.hidden = false;
  }
  return { show, clear };
}

export async function requestImportPreview(request, origin, body, template) {
  const result = await request('/api/setup/resume', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, review: true, templateId: template?.id }),
    signal: AbortSignal.timeout(12 * 60_000),
  }, origin);
  if (!result.reviewId) throw new Error(t('setup.importNoPreview'));
  if (!template || result.templateId === template.id) return result;

  // Older Companions may ignore templateId. Never offer that preview for activation.
  let message = t('setup.importTemplateIgnored', { name: template.name });
  try {
    await request('/api/setup/resume/discard', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewId: result.reviewId }), signal: AbortSignal.timeout(15_000),
    }, origin);
  } catch {
    message += t('setup.importDiscardFailed');
  }
  throw new Error(message);
}

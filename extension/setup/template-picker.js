import { RESUME_TEMPLATES } from '../shared/resume-templates.js';

export function createTemplatePicker({ fieldset, grid, name, count, baseLabel, baseHint }) {
  count.textContent = `${RESUME_TEMPLATES.length} RenderCV designs`;
  for (const template of RESUME_TEMPLATES) {
    const label = document.createElement('label');
    label.title = template.description;
    const preview = document.createElement('img');
    preview.alt = '';
    preview.src = `../shared/template-previews/${template.id}.png`;
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'resume-template';
    input.value = template.id;
    input.setAttribute('aria-description', template.description);
    const caption = document.createElement('span');
    caption.append(input, template.name);
    label.append(preview, caption);
    grid.append(label);
  }

  function selected() {
    const id = fieldset.querySelector('input:checked').value;
    return RESUME_TEMPLATES.find((template) => template.id === id);
  }
  const initial = { name: name.textContent, label: baseLabel.textContent, hint: baseHint.textContent };
  const layouts = {
    tex: {
      name: 'Original layout',
      label: 'Keep original template and layout',
      hint: 'Compile your TeX file with its own styling.',
    },
    pdf: {
      name: 'Standard editable layout',
      label: 'Standard editable layout',
      hint: 'PDF conversion rebuilds the layout. To keep the exact styling while editing, import the original TeX file.',
    },
  };
  let layout = initial;
  function updateName() {
    name.textContent = selected()?.name || layout.name;
  }
  function setFormat(format) {
    layout = layouts[format] || initial;
    baseLabel.textContent = layout.label;
    baseHint.textContent = layout.hint;
    updateName();
  }
  fieldset.addEventListener('change', updateName);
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
  if (!result.reviewId) throw new Error('The Companion did not return an import preview.');
  if (!template || result.templateId === template.id) return result;

  // Older Companions may ignore templateId. Never offer that preview for activation.
  let message = `The Companion did not apply ${template.name}. Update the Companion or select the first layout option.`;
  try {
    await request('/api/setup/resume/discard', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewId: result.reviewId }), signal: AbortSignal.timeout(15_000),
    }, origin);
  } catch {
    message += ' The unused preview could not be discarded.';
  }
  throw new Error(message);
}

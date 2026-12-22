import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { createOriginalPdfLinks, createTemplatePicker, requestImportPreview } from '../../extension/setup/template-picker.js';
import { RESUME_TEMPLATES } from '../../extension/shared/resume-templates.js';

test('Setup offers every bundled template as a native radio alongside the default layout', async (t) => {
  class Element extends EventTarget {
    children = [];
    append(...nodes) { this.children.push(...nodes); }
    setAttribute(key, value) { this[key] = value; }
  }
  const previous = globalThis.document;
  globalThis.document = { createElement: () => new Element() };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const group = { value: 'original' };
  const fieldset = new Element();
  fieldset.querySelector = (selector) => selector === 'input:checked' && group;
  const grid = new Element();
  const name = new Element();
  name.textContent = 'Original TeX or standard PDF';
  const baseLabel = new Element();
  const baseHint = new Element();
  const picker = createTemplatePicker({ fieldset, grid, name, count: new Element(), baseLabel, baseHint });
  assert.equal(picker.selected(), undefined);
  picker.setFormat('tex');
  assert.equal(name.textContent, 'Original layout');
  assert.equal(baseLabel.textContent, 'Keep original template and layout');
  assert.match(baseHint.textContent, /own styling/);
  assert.equal(grid.children.length, RESUME_TEMPLATES.length);
  for (const [index, label] of grid.children.entries()) {
    const [img, caption] = label.children;
    const [radio, text] = caption.children;
    const template = RESUME_TEMPLATES[index];
    assert.equal(radio.name, 'resume-template');
    assert.equal(radio.type, 'radio');
    assert.equal(radio['aria-description'], template.description);
    assert.equal(text, template.name);
    assert.equal(img.src, `../shared/template-previews/${template.id}.png`);
    await access(new URL(`../../extension/setup/${img.src}`, import.meta.url));
    group.value = radio.value;
    fieldset.dispatchEvent(new Event('change'));
    assert.equal(picker.selected(), template);
    assert.equal(name.textContent, template.name);
  }
  picker.setFormat('pdf');
  assert.equal(name.textContent, RESUME_TEMPLATES.at(-1).name, 'explicit choice survives a file switch');
  group.value = 'original';
  fieldset.dispatchEvent(new Event('change'));
  assert.equal(picker.selected(), undefined);
  assert.equal(name.textContent, 'Standard editable layout');
  assert.equal(baseLabel.textContent, 'Standard editable layout');
  assert.match(baseHint.textContent, /rebuilds the layout/);
  picker.setFormat('');
  assert.equal(name.textContent, 'Original TeX or standard PDF');
});

test('original PDF view and download both use the exact local bytes until replaced or discarded', async () => {
  const container = { hidden: true };
  const link = () => ({ removeAttribute(key) { delete this[key]; } });
  const view = link();
  const save = link();
  const links = createOriginalPdfLinks({ container, view, save });
  const source = new Blob(['%PDF-1.7\n', new Uint8Array([0, 129, 255])], { type: 'application/pdf' });
  links.show(source);
  assert.equal(container.hidden, false);
  const url = view.href;
  assert.match(url, /^blob:/);
  assert.equal(url, save.href);
  const original = await fetch(url);
  assert.equal(original.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(await original.arrayBuffer(), await source.arrayBuffer());
  links.show(new Blob(['%PDF-1.7\nOther upload'], { type: 'application/pdf' }));
  const next = view.href;
  assert.notEqual(next, url);
  await assert.rejects(fetch(url));
  links.clear();
  assert.equal(container.hidden, true);
  assert.equal(view.href, undefined);
  assert.equal(save.href, undefined);
  await assert.rejects(fetch(next));
});

test('default and themed imports request review without adding display settings to the payload', async () => {
  const origin = 'http://127.0.0.1:8787';
  for (const template of [undefined, ...RESUME_TEMPLATES]) {
    const request = async (endpoint, options, target) => {
      assert.equal(target, origin);
      assert.equal(endpoint, '/api/setup/resume');
      assert.equal(options.method, 'POST');
      const data = JSON.parse(options.body);
      assert.deepEqual(data, { format: 'tex', review: true, ...(template && { templateId: template.id }) });
      return { reviewId: 'preview', templateId: data.templateId };
    };
    assert.equal((await requestImportPreview(request, origin, { format: 'tex' }, template)).reviewId, 'preview');
  }
});

test('a mismatched or unsupported import theme discards only its own preview and blocks activation', async () => {
  const [template, other] = RESUME_TEMPLATES;
  const origin = 'http://127.0.0.1:8787';
  for (const templateId of [undefined, other.id]) {
    const calls = [];
    const request = async (endpoint, options, target) => {
      assert.equal(target, origin);
      calls.push([endpoint, JSON.parse(options.body)]);
      return { reviewId: 'unused', templateId };
    };
    await assert.rejects(requestImportPreview(request, origin, { format: 'pdf' }, template), /did not apply/);
    assert.deepEqual(calls, [
      ['/api/setup/resume', { format: 'pdf', review: true, templateId: template.id }],
      ['/api/setup/resume/discard', { reviewId: 'unused' }],
    ]);
  }
});

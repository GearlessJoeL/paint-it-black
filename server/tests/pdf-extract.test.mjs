import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { extractResumePdfText, inspectResumePdf } from '../pdf-extract.mjs';
import { createResumeSetup } from '../resume-setup.mjs';

// Build real PDFs without a fixture file, TeX, or an external PDF generator.
// All pages share the same high-resolution image but can position it differently.
function pdf(...contents) {
  const image = deflateSync(Buffer.alloc(1200 * 1200, 240)).toString('latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${contents.length} /Kids [${contents.map((_, i) => `${5 + 2 * i} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Differences [1 /uni0088 /uni0089 /uni0081] >> >>',
    `<< /Type /XObject /Subtype /Image /Width 1200 /Height 1200 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n${image}\nendstream`,
  ];
  for (const content of contents) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F 3 0 R >> /XObject << /Im 4 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  let data = '%PDF-1.7\n';
  const offsets = ['0000000000 65535 f '];
  for (const [i, obj] of objects.entries()) {
    offsets.push(`${String(data.length).padStart(10, '0')} 00000 n `);
    data += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const start = data.length;
  data += `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
  return Buffer.from(data, 'latin1');
}

const header = 'BT /F 12 Tf 30 740 Td (Example Candidate - Data analyst at a local library) Tj ET';
const experience = 'BT /F 12 Tf 30 490 Td (Analyzed 42 batches of circulation records each year.) Tj ET';
const scan = 'q 600 0 0 800 0 0 cm /Im Do Q';
const mixed = `${header} q 600 0 0 560 0 0 cm /Im Do Q`;

test('only actual page text reaches the resume conversion prompt', async () => {
  const bytes = pdf(header, experience);
  const text = await extractResumePdfText(bytes);
  assert.equal(text, 'Example Candidate - Data analyst at a local library\n\nAnalyzed 42 batches of circulation records each year.');
  assert.deepEqual(await inspectResumePdf(bytes), { text, pageCount: 2 });
  await assert.rejects(extractResumePdfText(bytes, { maxPages: 1 }), /no more than 1 page/);
  await assert.rejects(extractResumePdfText(pdf(scan, scan, scan, scan)), /no readable resume text/);
});

test('a missing text layer blocks conversion before backend selection and discards the staged import', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-pdf-input-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const config = { dataDir, extraPathDirs: [], resumeConfigured: false };
  const setup = createResumeSetup({ config, registry: { get: () => assert.fail('Should not contact a backend') } });
  for (const [bytes, message] of [
    [pdf(mixed), /Page 1 .*selectable text/],
    [pdf(`${scan} ${header}`), /Page 1 .*selectable text/],
    [pdf(header, scan), /Page 2 .*selectable text/],
    [pdf(scan, scan, scan, scan), /no readable resume text/],
  ]) {
    await assert.rejects(setup.importResume({
      filename: 'example.pdf', format: 'pdf', agentId: 'api', contentBase64: bytes.toString('base64'), review: true,
    }), message);
  }
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'resume')), []);
  assert.equal(config.resumeConfigured, false);
  // Inspecting a rendered draft is independent of import eligibility.
  assert.match((await inspectResumePdf(pdf(mixed))).text, /Data analyst/);
});

test('small logos and full-page images with searchable text are importable', async () => {
  const logo = 'q 50 0 0 50 500 690 cm /Im Do Q';
  const text = await extractResumePdfText(pdf(`${logo} ${header} ${experience}`));
  assert.match(text, /42 batches/);
  assert.equal(await extractResumePdfText(pdf(`${scan} ${header} ${experience}`)), text);
});

test('repeated unmapped text characters fail before conversion', async () => {
  const unmapped = 'BT /F 12 Tf 30 400 Td (bad\\001code\\002here\\003) Tj ET';
  await assert.rejects(extractResumePdfText(pdf(header + ' ' + unmapped)), /characters could not be read reliably/);
});

test('TeX list bullets without a Unicode map are recovered only at line starts', async () => {
  const list = [400, 370, 340].map((y) => 'BT /F 12 Tf 30 ' + y + ' Td (\\001 Ran training sessions.) Tj ET').join(' ');
  const text = await extractResumePdfText(pdf(header + ' ' + list));
  assert.equal(text.match(/^• Ran training sessions\./gm)?.length, 3);
});

test('wide PDF column gaps are retained for import only', async () => {
  const columns = 'BT /F 12 Tf 30 400 Td (Press House) Tj 400 0 Td (Salem) Tj ET';
  const bytes = pdf(header + ' ' + columns);
  assert.match(await extractResumePdfText(bytes), /Press House\tSalem/);
  assert.match((await inspectResumePdf(bytes)).text, /Press House Salem/);
});

test('a large name stays on its own line above closely spaced contact details', async () => {
  const rows = 'BT /F 32 Tf 40 730 Td (Taylor Example) Tj /F 11 Tf 0 -14 Td (taylor@example.test) Tj ET';
  const bytes = pdf(rows + ' ' + experience);
  for (const text of [await extractResumePdfText(bytes), (await inspectResumePdf(bytes)).text]) {
    assert.match(text, /^Taylor Example\ntaylor@example\.test\n/);
  }
});

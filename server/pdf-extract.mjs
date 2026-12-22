import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const MAX_PDF_TEXT = 80_000;
const MIN_PDF_TEXT = 40;

export function extractResumePdfText(bytes, options = {}) {
  return inspectResumePdf(bytes, { ...options, importing: true }).then(({ text }) => text);
}

export function inspectResumePdf(bytes, { timeoutMs = 15_000, signal, maxPages = 12, importing = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: 'resume-pdf-text', bytes, maxPages, importing },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.terminate().catch(() => {});
      if (error) reject(error); else resolve(value);
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error('Reading this PDF took too long. Try a smaller text-based PDF.')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    worker.on('message', (message) => {
      if (message.error) finish(Object.assign(new Error(message.error), { code: message.code }));
      else finish(null, message);
    });
    worker.on('error', () => finish(new Error('Could not read this PDF. Upload a text-based PDF or a LaTeX file.')));
    worker.on('exit', (code) => {
      if (!settled) finish(new Error(`PDF reader stopped before returning text (code ${code}).`));
    });
  });
}

class PdfInputError extends Error {}

// PDF images fill a transformed unit square. Measuring the visible area
// keeps high-resolution logos and small headshots eligible for import.
async function checkImageCoverage(page, items, { OPS, Util, AnnotationMode }) {
  const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const [left, bottom, right, top] = page.view;
  const pageArea = (right - left) * (top - bottom);
  const stack = [];
  let matrix = [1, 0, 0, 1, 0, 0];

  function checkImage(transform) {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    Util.axialAlignedBoundingBox([0, 0, 1, 1], transform, box);
    const visible = Util.intersect(box, page.view);
    if (!visible) return;
    const [x0, y0, x1, y1] = visible;
    const fraction = (x1 - x0) * (y1 - y0) / pageArea;
    if (fraction < 0.2) return;
    // Scans with OCR and decorative backgrounds can have a text layer.
    // For a page-sized image, a lone line across the top is insufficient.
    let count = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const item of items) {
      const [, , , , x, y] = item.transform;
      if (x < x0 || x > x1 || y < y0 || y > y1 || !item.str.trim()) continue;
      count += item.str.trim().length;
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      if (count >= MIN_PDF_TEXT && (fraction < 0.5 || maxY - minY >= (y1 - y0) * 0.15)) return;
    }
    throw new PdfInputError(`Page ${page.pageNumber} contains a large image with little or no selectable text. To avoid losing resume content, export a text-based PDF, run OCR, or upload a LaTeX file.`);
  }

  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i];
    const args = argsArray[i];
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
      stack.push(matrix);
      if (op === OPS.paintFormXObjectBegin && args[0]) matrix = Util.transform(matrix, args[0]);
    } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) {
      matrix = stack.pop() || matrix;
    } else if (op === OPS.transform) {
      matrix = Util.transform(matrix, args);
    } else if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject || op === OPS.paintImageMaskXObject) {
      checkImage(matrix);
    } else if (op === OPS.paintImageXObjectRepeat) {
      const [, sx, sy, positions] = args;
      for (let j = 0; j < positions.length; j += 2) {
        checkImage(Util.transform(matrix, [sx, 0, 0, sy, positions[j], positions[j + 1]]));
      }
    } else if (op === OPS.paintInlineImageXObjectGroup) {
      for (const { transform } of args[1]) checkImage(Util.transform(matrix, transform));
    }
  }
}

if (!isMainThread && workerData?.kind === 'resume-pdf-text') {
  let task;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    task = pdfjs.getDocument({
      data: new Uint8Array(workerData.bytes),
      isEvalSupported: false,
      disableFontFace: true,
      // Limit image decoding in the worker. Fail closed instead of having
      // PDF.js silently remove an oversized image from the operator list.
      maxImageSize: 16_000_000,
      stopAtErrors: workerData.importing,
      verbosity: 0,
    });
    const doc = await task.promise;
    if (doc.numPages > workerData.maxPages) {
      throw new PdfInputError(`Please choose a resume PDF with no more than ${workerData.maxPages} ${workerData.maxPages === 1 ? 'page' : 'pages'}.`);
    }
    const pages = [];
    let length = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      // Only actual PDF text may contribute to the minimum or the model prompt.
      // Preserve wide column gaps so a right-aligned city or date does not
      // become part of an employer name. Read-back stays plain text.
      const columnGap = (page.view[2] - page.view[0]) * 0.08;
      const body = items.map(({ str, width, height, transform, hasEOL }, index) => {
        const value = workerData.importing && str === ' ' && width >= columnGap ? '\t' : str;
        // PDF.js sometimes measures line separation against an oversized
        // name and folds the contact row into it. Require a full smaller
        // line of vertical movement and a return into the previous run.
        const prev = items[index - 1];
        const newRow = height > 0 && prev?.height >= 1.5 * height && !prev.hasEOL &&
          prev.transform[5] - transform[5] >= height &&
          transform[4] < prev.transform[4] + prev.width;
        return (newRow ? '\n' : '') + value + (hasEOL ? '\n' : '');
      }).join('').trim()
        // TeX's default TS1 text bullet can have no Unicode map. Its byte
        // 0x88 is recoverable at a list boundary, never inside a word.
        .replace(/^[ \t]*\u0088(?:[ \t]*\n[ \t]*|[ \t]+)/gm, '• ');
      length += body.length;
      if (length > MAX_PDF_TEXT) throw new PdfInputError('This PDF contains too much text. Choose a shorter resume.');
      pages.push({ page, items, body });
    }
    const text = pages.map(({ body }) => body).join('\n\n').trim();
    if (text.replace(/\s+/g, ' ').length < MIN_PDF_TEXT || !/\p{L}/u.test(text)) {
      throw Object.assign(new PdfInputError('This PDF has no readable resume text. Upload a text-based PDF or a LaTeX file.'), { code: 'PDF_NO_TEXT' });
    }
    if (workerData.importing) {
      // Missing font mappings can turn ligatures, punctuation and bullets
      // into control codes even when the page looks correct in a viewer.
      const unmapped = text.match(/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\ufffd]/gu);
      if (unmapped?.length >= 3) {
        throw new PdfInputError('Some PDF characters could not be read reliably. Export with searchable Unicode text or upload the LaTeX source.');
      }
      for (const { page, items } of pages) {
        await checkImageCoverage(page, items, pdfjs);
        page.cleanup();
      }
    }
    parentPort.postMessage({ text, pageCount: doc.numPages });
  } catch (error) {
    parentPort.postMessage({
      code: error instanceof PdfInputError ? error.code : undefined,
      error: error instanceof PdfInputError ? error.message : 'Could not read this PDF. Upload an unencrypted text-based PDF or a LaTeX file.',
    });
  } finally {
    await task?.destroy().catch(() => {});
  }
}

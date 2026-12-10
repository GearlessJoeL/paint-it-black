import { companionFetch } from './companion-client.js';

const MAX_PDF_BYTES = 32 * 1024 * 1024;

export async function fetchPdf(serverUrl, resource, { signal } = {}) {
  const response = await companionFetch(serverUrl, resource, { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`Could not open PDF (HTTP ${response.status}).`);
  if (!/^application\/pdf\b/i.test(response.headers.get('content-type') || '')) {
    throw new Error('The Companion did not return a PDF.');
  }
  const length = Number(response.headers.get('content-length'));
  if (length > MAX_PDF_BYTES) throw new Error('This PDF is too large to open.');
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_PDF_BYTES) throw new Error('This PDF is too large to open.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const pdf = new Blob(chunks, { type: 'application/pdf' });
  if (await pdf.slice(0, 5).text() !== '%PDF-') throw new Error('This PDF could not be read.');
  return pdf;
}

export async function savePdfAs(pdf, filename) {
  const url = URL.createObjectURL(pdf);
  const name = String(filename || 'resume.pdf').split(/[\\/]/).at(-1).replace(/[\u0000-\u001f]/g, '').trim();
  let downloadId;
  function release() {
    chrome.downloads.onChanged.removeListener(onChanged);
    URL.revokeObjectURL(url);
  }
  function onChanged(change) {
    if (change.id === downloadId && ['complete', 'interrupted'].includes(change.state?.current)) release();
  }
  chrome.downloads.onChanged.addListener(onChanged);
  try {
    downloadId = await chrome.downloads.download({ url, filename: name || 'resume.pdf', saveAs: true });
    const [download] = await chrome.downloads.search({ id: downloadId });
    if (!download || download.state !== 'in_progress') release();
    return downloadId;
  } catch (error) {
    release();
    throw error;
  }
}

export function pdfTabUrl({ serverUrl, resource, filename }) {
  const origin = new URL(serverUrl).origin;
  const pdf = new URL(resource, origin);
  if (pdf.origin !== origin || !pdf.pathname.startsWith('/api/')) throw new Error('Invalid Companion PDF.');
  const url = new URL(chrome.runtime.getURL('preview/pdf-tab.html'));
  url.hash = new URLSearchParams({ origin, asset: pdf.pathname + pdf.search, filename: filename || 'resume.pdf' });
  return url.href;
}

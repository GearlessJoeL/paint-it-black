import { fetchPdf, savePdfAs } from '../pdf-files.js';
import { renderNativePdfFrame } from './native-pdf-viewer.js';

const params = new URLSearchParams(location.hash.slice(1));
const origin = params.get('origin');
const asset = params.get('asset');
const filename = params.get('filename') || 'resume.pdf';
const status = document.getElementById('status');
const save = document.getElementById('save');
document.getElementById('filename').textContent = filename;
document.title = filename;

try {
  if (!origin || !asset) throw new Error('Open a saved revision from Paint It Black.');
  const pdf = await fetchPdf(origin, asset);
  const pdfUrl = URL.createObjectURL(pdf);
  renderNativePdfFrame({ pdfUrl, containerEl: document.getElementById('pdf'), title: filename });
  window.addEventListener('pagehide', (event) => { if (!event.persisted) URL.revokeObjectURL(pdfUrl); });
  status.hidden = true;
  save.disabled = false;
  save.addEventListener('click', async () => {
    try {
      await savePdfAs(pdf, filename);
      status.hidden = true;
    } catch (error) {
      status.textContent = error.message;
      status.hidden = false;
    }
  });
} catch (error) {
  status.textContent = error.message;
}

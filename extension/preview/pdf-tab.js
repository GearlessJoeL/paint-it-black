import { fetchPdf, savePdfAs } from '../pdf-files.js';
import { resumeFilePath } from '../resume-artifacts.js';
import { onPdfSaved, publishReviewActivity } from '../sidepanel/review-activity.js';
import { renderNativePdfFrame } from './native-pdf-viewer.js';
import { applyI18n, initLanguageFromStorage, normalizeLanguage, setLanguage, t } from '../shared/i18n.js';

await initLanguageFromStorage();
applyI18n();

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  setLanguage(normalizeLanguage(changes.settings.newValue?.language));
  applyI18n();
});

const params = new URLSearchParams(location.hash.slice(1));
const origin = params.get('origin');
const asset = params.get('asset');
const filename = params.get('filename') || 'resume.pdf';
const status = document.getElementById('status');
const save = document.getElementById('save');
document.getElementById('filename').textContent = filename;
document.title = filename;

// The same tab UI also displays setup imports, which have no conversation.
async function previewOwner() {
  if (!asset?.startsWith('/api/resumes/')) return null;
  const { previewSession: session } = await chrome.storage.session.get('previewSession');
  const version = session?.viewingVersion ?? session?.result?.activeVersion;
  if (session?.serverUrl !== origin || !session.result?.resumeId ||
      asset !== resumeFilePath(session.result.resumeId, 'pdf', version)) return null;
  return { session, version };
}

try {
  if (!origin || !asset) throw new Error(t('pdfTab.openFromApp'));
  const [pdf, owner] = await Promise.all([fetchPdf(origin, asset), previewOwner().catch(() => null)]);
  const pdfUrl = URL.createObjectURL(pdf);
  renderNativePdfFrame({ pdfUrl, containerEl: document.getElementById('pdf'), title: filename });
  window.addEventListener('pagehide', (event) => { if (!event.persisted) URL.revokeObjectURL(pdfUrl); });
  status.hidden = true;
  save.disabled = false;
  save.addEventListener('click', async () => {
    try {
      const downloadId = await savePdfAs(pdf, filename);
      if (owner) onPdfSaved(downloadId, () =>
        publishReviewActivity(owner.session, 'saveAs', { version: owner.version }).catch(() => {}));
      status.hidden = true;
    } catch (error) {
      status.textContent = error.message;
      status.hidden = false;
    }
  });
} catch (error) {
  status.textContent = error.message;
}

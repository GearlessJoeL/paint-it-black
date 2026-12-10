/**
 * Build a URL suitable for Chrome's native PDFium viewer inside an <iframe>.
 * - HTTP(S) URLs get `inline=1` (so the companion sends Content-Disposition: inline),
 *   an optional `_r` cache-buster, and `#view=FitH`.
 * - `blob:` URLs only get `#view=FitH` (query params would invalidate a blob URL).
 * - Other protocols or empty inputs return ''.
 */
export function buildNativePdfUrl(pdfUrl, { cacheBust } = {}) {
  if (typeof pdfUrl !== 'string' || !pdfUrl.trim()) return '';

  if (pdfUrl.startsWith('blob:')) {
    const base = pdfUrl.split('#')[0];
    return `${base}#view=FitH`;
  }

  let url;
  try {
    url = new URL(pdfUrl);
  } catch {
    return '';
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return '';
  }

  url.searchParams.set('inline', '1');
  if (cacheBust !== undefined && cacheBust !== null && cacheBust !== '') {
    url.searchParams.set('_r', String(cacheBust));
  }
  url.hash = 'view=FitH';
  return url.href;
}

/**
 * Mount or reuse a Chrome-native PDF <iframe> inside `containerEl`.
 * Returns `{ url, reused }`.
 */
export function renderNativePdfFrame({
  pdfUrl,
  containerEl,
  title = 'Resume PDF preview',
  cacheBust = '',
  forceReload = false,
}) {
  const targetUrl = buildNativePdfUrl(pdfUrl, { cacheBust });
  if (!targetUrl) {
    throw new Error('Invalid PDF URL');
  }

  const existing = containerEl.querySelector('iframe.pdf-native-frame');
  if (!forceReload && existing && existing.dataset?.pdfUrl === targetUrl) {
    return { url: targetUrl, reused: true };
  }

  const iframe = document.createElement('iframe');
  iframe.className = 'pdf-native-frame';
  iframe.title = title;
  iframe.src = targetUrl;
  iframe.dataset.pdfUrl = targetUrl;

  containerEl.replaceChildren(iframe);
  return { url: targetUrl, reused: false };
}

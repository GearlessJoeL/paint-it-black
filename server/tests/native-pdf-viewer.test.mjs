import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNativePdfUrl, renderNativePdfFrame } from '../../extension/preview/native-pdf-viewer.js';

function createDomStub() {
  const previousDocument = globalThis.document;
  const createdElements = [];

  globalThis.document = {
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        title: '',
        src: '',
        dataset: {},
      };
      createdElements.push(el);
      return el;
    },
  };

  function createContainer() {
    let children = [];
    let replaceCalls = 0;
    return {
      get children() {
        return children;
      },
      get replaceCalls() {
        return replaceCalls;
      },
      querySelector(selector) {
        if (selector === 'iframe.pdf-native-frame') {
          return children.find((child) => child.tagName === 'IFRAME' && child.className === 'pdf-native-frame') || null;
        }
        return null;
      },
      replaceChildren(...next) {
        replaceCalls += 1;
        children = next;
      },
    };
  }

  return {
    createContainer,
    createdElements,
    restore() {
      globalThis.document = previousDocument;
    },
  };
}

test('buildNativePdfUrl formats HTTP(S) URLs with inline=1, optional _r, and #view=FitH while preserving existing params', () => {
  const url = buildNativePdfUrl('http://127.0.0.1:4891/api/tailored/acme-swe/revisions/2/pdf?token=abc', {
    cacheBust: '12345-1',
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'http://127.0.0.1:4891');
  assert.equal(parsed.pathname, '/api/tailored/acme-swe/revisions/2/pdf');
  assert.equal(parsed.searchParams.get('token'), 'abc');
  assert.equal(parsed.searchParams.get('inline'), '1');
  assert.equal(parsed.searchParams.get('_r'), '12345-1');
  assert.equal(parsed.hash, '#view=FitH');

  const withoutBust = buildNativePdfUrl('https://localhost:3000/resume.pdf');
  const parsedNoBust = new URL(withoutBust);
  assert.equal(parsedNoBust.searchParams.get('inline'), '1');
  assert.equal(parsedNoBust.searchParams.has('_r'), false);
  assert.equal(parsedNoBust.hash, '#view=FitH');
});

test('buildNativePdfUrl formats blob: URLs with #view=FitH without query params and replaces existing hashes', () => {
  const blobUrl = 'blob:chrome-extension://abcdefghijklmnop/1234-5678#page=3';
  assert.equal(
    buildNativePdfUrl(blobUrl, { cacheBust: '999' }),
    'blob:chrome-extension://abcdefghijklmnop/1234-5678#view=FitH',
  );
  assert.equal(
    buildNativePdfUrl('blob:chrome-extension://abcdefghijklmnop/abcd'),
    'blob:chrome-extension://abcdefghijklmnop/abcd#view=FitH',
  );
});

test('buildNativePdfUrl rejects empty strings and unsupported protocols', () => {
  assert.equal(buildNativePdfUrl(''), '');
  assert.equal(buildNativePdfUrl('   '), '');
  assert.equal(buildNativePdfUrl(null), '');
  assert.equal(buildNativePdfUrl('javascript:alert(1)'), '');
  assert.equal(buildNativePdfUrl('file:///Users/joel/resume.pdf'), '');
  assert.equal(buildNativePdfUrl('data:application/pdf;base64,JVBERi0='), '');
});

test('renderNativePdfFrame mounts, reuses unchanged, and replaces on forceReload or URL change', () => {
  const dom = createDomStub();
  try {
    const container = dom.createContainer();
    const firstUrl = 'http://127.0.0.1:4891/api/tailored/acme/pdf';

    const first = renderNativePdfFrame({
      pdfUrl: firstUrl,
      containerEl: container,
      title: 'Resume PDF preview — resume.pdf',
      cacheBust: '100-0',
    });
    assert.equal(first.reused, false);
    assert.equal(container.replaceCalls, 1);
    assert.equal(container.children.length, 1);
    const frame1 = container.children[0];
    assert.equal(frame1.className, 'pdf-native-frame');
    assert.equal(frame1.title, 'Resume PDF preview — resume.pdf');
    assert.equal(frame1.src, first.url);
    assert.equal(frame1.dataset.pdfUrl, first.url);

    // Same target URL and forceReload=false reuses existing iframe
    const second = renderNativePdfFrame({
      pdfUrl: firstUrl,
      containerEl: container,
      title: 'Resume PDF preview — resume.pdf',
      cacheBust: '100-0',
      forceReload: false,
    });
    assert.equal(second.reused, true);
    assert.equal(container.replaceCalls, 1);
    assert.equal(container.children[0], frame1);

    // forceReload=true replaces even if cacheBust were identical
    const third = renderNativePdfFrame({
      pdfUrl: firstUrl,
      containerEl: container,
      cacheBust: '100-0',
      forceReload: true,
    });
    assert.equal(third.reused, false);
    assert.equal(container.replaceCalls, 2);
    assert.notEqual(container.children[0], frame1);

    // Switching to a blob URL replaces the iframe
    const blobResult = renderNativePdfFrame({
      pdfUrl: 'blob:chrome-extension://ext-id/candidate-1',
      containerEl: container,
      cacheBust: '100-1',
    });
    assert.equal(blobResult.reused, false);
    assert.equal(blobResult.url, 'blob:chrome-extension://ext-id/candidate-1#view=FitH');
    assert.equal(container.replaceCalls, 3);
    assert.equal(container.children[0].src, 'blob:chrome-extension://ext-id/candidate-1#view=FitH');

    // Invalid URL throws
    assert.throws(() => renderNativePdfFrame({ pdfUrl: 'file:///etc/passwd', containerEl: container }), /Invalid PDF URL/);
  } finally {
    dom.restore();
  }
});

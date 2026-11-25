import { parentPort, workerData } from 'node:worker_threads';
import { PDFParse } from 'pdf-parse';

let parser;
try {
  parser = new PDFParse({
    data: new Uint8Array(workerData), isEvalSupported: false, disableFontFace: true, verbosity: 0,
  });
  const { total } = await parser.getInfo();
  parentPort.postMessage(total);
} catch {
  parentPort.postMessage(null);
} finally {
  await parser?.destroy().catch(() => {});
}

import { parentPort, workerData } from 'node:worker_threads';

import type {
  PdfWorkerRequest,
  PdfWorkerResponse,
} from './pdf-worker-protocol.js';

/**
 * Entry point of the reading thread (ADR-056). Everything that touches the
 * untrusted file runs here, so a stuck or greedy file is stopped by ending
 * the thread. Only rows or a failure code leave it.
 */
/** Nothing in a statement may reach the network, whatever the library does. */
function withoutNetwork(): void {
  const refuse = (): never => {
    throw new Error('No network while a file is read.');
  };
  for (const name of ['fetch', 'WebSocket', 'EventSource']) {
    Object.defineProperty(globalThis, name, {
      configurable: false,
      value: refuse,
      writable: false,
    });
  }
}

async function read(request: PdfWorkerRequest): Promise<PdfWorkerResponse> {
  withoutNetwork();
  const { preflightPdf } = await import('./pdf-preflight.js');
  const refused = preflightPdf(request.bytes);
  if (refused !== null) return { ok: false, reason: refused };
  const { extractPdfText } = await import('./pdf-text-extraction.js');
  const extraction = await extractPdfText(request.bytes);
  if (!extraction.ok) return extraction;
  const { readStatementPages } = await import('./read-statement-pages.js');
  return readStatementPages(
    extraction.document,
    request.maxRows,
    request.bankTemplate,
  );
}

read(workerData as PdfWorkerRequest)
  .catch((): PdfWorkerResponse => ({ ok: false, reason: 'unreadable_content' }))
  .then((response) => {
    parentPort?.postMessage(response);
  })
  .catch(() => {
    process.exitCode = 1;
  });

import { PDF_MAX_OBJECTS } from './pdf-limits.js';

const TAIL_BYTES = 1024;

export type PdfPreflightFailure =
  | 'unreadable_content'
  | 'resource_limit_exceeded';

/** `%PDF-` at the first byte: the real type of the file (RNF-030). */
export function hasPdfSignature(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
}

/**
 * Cheap checks before the PDF library sees the file. Without `%%EOF` at the
 * end the file was cut: the library would rebuild what is left and entries
 * would go missing without notice, so it is refused. The object count adds
 * what each compressed object stream declares (`/N`).
 */
export function preflightPdf(bytes: Uint8Array): PdfPreflightFailure | null {
  if (!hasPdfSignature(bytes)) return 'unreadable_content';
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tail = view.subarray(Math.max(0, view.length - TAIL_BYTES));
  if (!tail.includes('%%EOF')) return 'unreadable_content';
  let objects = 0;
  for (
    let at = view.indexOf(' obj');
    at !== -1;
    at = view.indexOf(' obj', at + 4)
  ) {
    objects += 1;
    if (objects > PDF_MAX_OBJECTS) return 'resource_limit_exceeded';
  }
  for (
    let at = view.indexOf('/ObjStm');
    at !== -1;
    at = view.indexOf('/ObjStm', at + 7)
  ) {
    // The dictionary around the type name; its order is free.
    const dictionary = view
      .subarray(Math.max(0, at - 200), at + 200)
      .toString('latin1');
    const declared = /\/N\s+(\d{1,9})/u.exec(dictionary)?.[1];
    objects += Number.parseInt(declared ?? '0', 10);
    if (objects > PDF_MAX_OBJECTS) return 'resource_limit_exceeded';
  }
  return null;
}

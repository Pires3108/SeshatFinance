import type {
  ImportFileInspection,
  ImportFileInspector,
} from '@seshat/application';
import { isImportFormat, type ImportFormat } from '@seshat/domain';

import { hasPdfSignature } from '../pdf/pdf-preflight.js';
import { XlsxWorkbook } from '../xlsx/xlsx-workbook.js';

const zipSignature = [0x50, 0x4b, 0x03, 0x04];
/** Magic numbers that can never start a text statement. */
const binarySignatures: readonly (readonly number[])[] = [
  zipSignature,
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0x25, 0x50, 0x44, 0x46], // PDF
  [0x47, 0x49, 0x46, 0x38], // GIF
  [0xff, 0xd8, 0xff], // JPEG
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // Windows executable
  [0x1f, 0x8b], // gzip
  [0x52, 0x61, 0x72, 0x21], // RAR
  [0x37, 0x7a, 0xbc, 0xaf], // 7z
  [0xd0, 0xcf, 0x11, 0xe0], // legacy Office
];
const utf8Bom = [0xef, 0xbb, 0xbf];
const allowedControlBytes = new Set([0x09, 0x0a, 0x0c, 0x0d]);

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return (
    bytes.length >= signature.length &&
    signature.every((value, index) => bytes[index] === value)
  );
}

/** Text has no NUL and no control bytes other than tab, LF, FF and CR. */
function isText(bytes: Uint8Array): boolean {
  for (const value of bytes) {
    if (value === 0x7f) return false;
    if (value < 0x20 && !allowedControlBytes.has(value)) return false;
  }
  return true;
}

function head(bytes: Uint8Array, length: number): string {
  const start = startsWith(bytes, utf8Bom) ? utf8Bom.length : 0;
  return new TextDecoder('latin1').decode(
    bytes.subarray(start, start + length),
  );
}

function extensionOf(fileName: string): string {
  const base = fileName.split(/[\\/]/u).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/**
 * RNF-030: the extension defines the format, a declared format must match
 * it, and the content must match the real type. Nothing is executed.
 */
export class SignatureImportFileInspector implements ImportFileInspector {
  public inspect(
    input: Readonly<{
      bytes: Uint8Array;
      fileName: string;
      declaredFormat?: ImportFormat | undefined;
    }>,
  ): ImportFileInspection {
    const { bytes } = input;
    if (bytes.length === 0) return { ok: false, reason: 'empty_file' };
    const extension = extensionOf(input.fileName);
    if (!isImportFormat(extension)) {
      return { ok: false, reason: 'unsupported_extension' };
    }
    const format = extension;
    if (input.declaredFormat !== undefined && input.declaredFormat !== format) {
      return { ok: false, reason: 'format_mismatch' };
    }
    if (format === 'xlsx') {
      if (!startsWith(bytes, zipSignature)) {
        return { ok: false, reason: 'signature_mismatch' };
      }
      // ZIP limits, macro parts and the spreadsheetml main part; no sheet
      // is inflated here (the parser opens the workbook once).
      const opened = XlsxWorkbook.inspect(bytes);
      if (opened.ok) return { format, ok: true };
      if (opened.reason === 'macro_enabled') {
        return { ok: false, reason: 'macro_enabled' };
      }
      return {
        ok: false,
        reason:
          opened.reason === 'unsafe_content'
            ? 'unsafe_archive'
            : 'signature_mismatch',
      };
    }
    if (format === 'pdf') {
      // Only the type: the content is read later, in its own thread.
      return hasPdfSignature(bytes)
        ? { format, ok: true }
        : { ok: false, reason: 'signature_mismatch' };
    }
    if (binarySignatures.some((signature) => startsWith(bytes, signature))) {
      return { ok: false, reason: 'signature_mismatch' };
    }
    if (!isText(bytes)) return { ok: false, reason: 'binary_content' };
    const start = head(bytes, 1024).trimStart();
    if (format === 'json' && !/^[[{]/u.test(start)) {
      return { ok: false, reason: 'signature_mismatch' };
    }
    if (format === 'ofx' && !/OFXHEADER|<OFX>/iu.test(start)) {
      return { ok: false, reason: 'signature_mismatch' };
    }
    return { format, ok: true };
  }
}

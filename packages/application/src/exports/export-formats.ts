import type { ExportDocument } from './build-export.js';
import { serializeExportCsv } from './serialize-export-csv.js';
import { serializeExportJson } from './serialize-export-json.js';
import { writeZip } from './zip-writer.js';

export const exportFormats = ['csv', 'json'] as const;
export type ExportFormat = (typeof exportFormats)[number];

export type ExportFormatWriter = Readonly<{
  contentType: string;
  extension: string;
  write(document: ExportDocument): AsyncIterable<string | Uint8Array>;
}>;

/**
 * How each format becomes one file. A new format is one more entry here: the
 * request, the worker, the storage and the download do not depend on it. The
 * XLSX view (US-083) already yields bytes and fits as it is.
 */
export const exportFormatWriters: Readonly<
  Record<ExportFormat, ExportFormatWriter>
> = {
  /** One CSV per set and the manifest, in one ZIP. */
  csv: {
    contentType: 'application/zip',
    extension: 'zip',
    write: (document) =>
      writeZip(
        serializeExportCsv(document),
        new Date(document.manifest.generated_at),
      ),
  },
  json: {
    contentType: 'application/json; charset=utf-8',
    extension: 'json',
    write: serializeExportJson,
  },
};

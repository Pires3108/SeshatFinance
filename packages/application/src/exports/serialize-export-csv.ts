import type {
  ExportDocument,
  ExportDocumentSet,
  ExportRow,
} from './build-export.js';
import {
  EXPORT_CONTRACT,
  EXPORT_INCLUSION_FIELD,
  type ExportField,
  type ExportSetName,
} from './export-contract.js';
import {
  brazilianDate,
  exportZoneOf,
  localTimeAt,
} from './export-local-time.js';
import {
  isExportMoney,
  type ExportJson,
  type ExportValue,
} from './export-values.js';

/** One file of a CSV export: one per set, plus the manifest. */
export type ExportFile = Readonly<{
  name: string;
  chunks(): AsyncIterable<string>;
}>;

const LINE_BREAK = '\r\n';
/**
 * Cells a spreadsheet may evaluate: a formula sign, also in its full-width
 * form, after optional blanks, or a leading control blank. A cell that
 * already starts with an apostrophe is marked too, so removing one leading
 * apostrophe always restores the original text.
 */
const FORMULA_START = /^(?:\s*[=+\-@＝＋－＠]|[\t\r\n'])/u;

/** Added to the manifest beside the CSVs, for whoever reads the files. */
const CSV_NOTES = {
  text_escape: 'leading_apostrophe',
  text_escape_note:
    'Um texto que uma planilha leria como fórmula, ou que já começava por apóstrofo, recebeu um apóstrofo no início. Remova um apóstrofo inicial para obter o texto original.',
} as const;

/**
 * The CSV form of an export (RF-083, ADR-060): one RFC 4180 file per set in
 * UTF-8 without BOM, with comma, CRLF and a header even without rows, and
 * `manifest.json` with the filters and counts. A null is an empty cell and
 * an empty text is `""`.
 */
export function serializeExportCsv(
  document: ExportDocument,
): readonly ExportFile[] {
  return [
    {
      chunks: () =>
        single(
          `${JSON.stringify({ ...document.manifest, csv: CSV_NOTES }, null, 2)}\n`,
        ),
      name: 'manifest.json',
    },
    ...document.sets.map((set) => ({
      chunks: () => csvChunks(set, document.manifest.time_zone),
      name: `${set.name}.csv`,
    })),
  ];
}

/**
 * Header of a set. Money takes two columns; a date or instant is followed by
 * its Brazilian form, the instant in the zone of the record or of the export.
 */
export function exportCsvHeader(set: ExportSetName): readonly string[] {
  return [
    ...EXPORT_CONTRACT[set].fields.flatMap(({ kind, name }) => {
      if (kind === 'money') return [name, `${name}_currency`];
      if (kind === 'date' || kind === 'instant') return [name, `${name}_br`];
      return [name];
    }),
    EXPORT_INCLUSION_FIELD,
  ];
}

/** Text safe to open in a spreadsheet; see FORMULA_START. */
export function protectSpreadsheetText(value: string): string {
  return FORMULA_START.test(value) ? `'${value}` : value;
}

async function* csvChunks(
  set: ExportDocumentSet,
  exportZone: string,
): AsyncGenerator<string> {
  yield `${exportCsvHeader(set.name).join(',')}${LINE_BREAK}`;
  const { fields } = EXPORT_CONTRACT[set.name];
  for await (const page of set.pages())
    yield page
      .map((row) => `${line(fields, row, exportZone)}${LINE_BREAK}`)
      .join('');
}

function line(
  fields: readonly ExportField[],
  row: ExportRow,
  exportZone: string,
): string {
  return [
    ...fields.flatMap((field) => cells(field, row.values, exportZone)),
    row.inclusion,
  ].join(',');
}

function cells(
  field: ExportField,
  values: ExportRow['values'],
  exportZone: string,
): readonly string[] {
  const value: ExportValue = values[field.name] ?? null;
  switch (field.kind) {
    case 'money':
      return isExportMoney(value) ? [value.amount, value.currency] : ['', ''];
    case 'date':
      return typeof value === 'string'
        ? [value, brazilianDate(value)]
        : ['', ''];
    case 'instant':
      return typeof value === 'string'
        ? [
            value,
            brazilianInstant(value, exportZoneOf(field, values, exportZone)),
          ]
        : ['', ''];
    case 'text':
      return [typeof value === 'string' ? text(value) : ''];
    default:
      return [plain(value)];
  }
}

function text(value: string): string {
  return value === '' ? '""' : quoted(protectSpreadsheetText(value));
}

function plain(value: ExportJson): string {
  if (value === null) return '';
  return typeof value === 'object'
    ? quoted(JSON.stringify(value))
    : quoted(String(value));
}

function quoted(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function brazilianInstant(instant: string, zone: string): string {
  const { date, time } = localTimeAt(instant, zone);
  return `${brazilianDate(date)} ${time}`;
}

// eslint-disable-next-line @typescript-eslint/require-await -- one ready chunk
async function* single(chunk: string): AsyncGenerator<string> {
  yield chunk;
}

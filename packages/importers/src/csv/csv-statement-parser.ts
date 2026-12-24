import type {
  StatementParseInput,
  StatementParser,
  StatementParseResult,
  StatementPreviewResult,
} from '@seshat/application';
import {
  IMPORT_MAPPING_MAX_HEADER_ROW,
  IMPORT_MAX_ROWS,
  type ImportFormat,
} from '@seshat/domain';
import { parse } from 'csv-parse/sync';

import {
  appliedTemplate,
  nothingToCheck,
  unusedTemplate,
  withoutDirection,
} from '../bank-templates/bank-template.js';
import { detectCsvTemplate } from '../bank-templates/csv-bank-templates.js';

import {
  mapTable,
  previewSheet,
  suggestMapping,
} from '../table/column-mapping.js';
import {
  cellText,
  textCell,
  type StatementTable,
} from '../table/statement-table.js';

export {
  csvHeaderAliases,
  detectCsvDecimalConvention,
  normalizeCsvAmount,
  normalizeCsvDate,
  type CsvDecimalConvention,
} from '../table/column-mapping.js';

const MAX_RECORD_BYTES = 64 * 1024;
const CSV_SHEET_NAME = 'CSV';

export type CsvDelimiter = ',' | ';' | '\t';

/** Decodes UTF-8 (with or without BOM), falling back to Windows-1252. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/**
 * The delimiter most used outside quotes in the first line that has any:
 * some banks print a title above the table. Ties prefer tab, then `;`; a
 * file without any is `,`.
 */
export function detectCsvDelimiter(text: string): CsvDelimiter {
  const counts: Record<CsvDelimiter, number> = { '\t': 0, ',': 0, ';': 0 };
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (character === '\n' || character === '\r') {
      if (Object.values(counts).some((count) => count > 0)) break;
    } else if (character === '\t' || character === ';' || character === ',') {
      counts[character] += 1;
    }
  }
  let best: CsvDelimiter = ',';
  for (const candidate of [';', '\t'] as const) {
    if (counts[candidate] > 0 && counts[candidate] >= counts[best]) {
      best = candidate;
    }
  }
  return best;
}

type TableRead =
  | Readonly<{ ok: true; table: StatementTable }>
  | Readonly<{ ok: false; reason: 'unreadable_content' | 'no_rows' }>;

/** Reads the text into a one-sheet table; `limit` records at most. */
function readTable(bytes: Uint8Array, limit: number): TableRead {
  const text = decode(bytes).replace(/^\ufeff/u, '');
  const delimiter = detectCsvDelimiter(text);
  let records: string[][];
  try {
    records = parse(text, {
      bom: true,
      delimiter,
      max_record_size: MAX_RECORD_BYTES,
      relax_column_count: true,
      skip_empty_lines: true,
      to: limit + 1,
      trim: true,
    });
  } catch {
    return { ok: false, reason: 'unreadable_content' };
  }
  if (records.length === 0) return { ok: false, reason: 'no_rows' };
  return {
    ok: true,
    table: {
      commaSeparated: delimiter === ',',
      date1904: false,
      sheets: [
        {
          name: CSV_SHEET_NAME,
          overflow: records.length > limit,
          rows: records.slice(0, limit).map((record, index) => ({
            cells: record.map(textCell),
            number: index + 1,
          })),
        },
      ],
    },
  };
}

/**
 * CSV statements (ADR-051, US-072, US-073): `,`, `;` or tab separated,
 * UTF-8 (with or without BOM) or Windows-1252. Without a mapping, the
 * header aliases (pt-BR and English) suggest one; a header without date,
 * description and amount (or debit and credit) is `unknown_columns` until
 * the holder maps the columns. A known bank layout (US-079) is read by its
 * own template unless the holder maps the columns or refuses it. Cells are plain text; nothing is evaluated.
 */
export class CsvStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'csv';

  public parse(input: StatementParseInput): StatementParseResult {
    const read = readTable(
      input.bytes,
      input.maxRows + IMPORT_MAPPING_MAX_HEADER_ROW,
    );
    if (!read.ok) return read;
    const sheet = read.table.sheets[0];
    const records =
      sheet?.rows.map(({ cells }) => cells.map((cell) => cellText(cell))) ?? [];
    const found = detectCsvTemplate(records);
    if (
      found?.detection.known === true &&
      input.mapping == null &&
      input.bankTemplate !== 'none'
    ) {
      const { detection, template } = found;
      const { check, rows } = template.read(records);
      if (rows.length > input.maxRows) {
        return { ok: false, reason: 'too_many_rows' };
      }
      const bankTemplate = appliedTemplate(detection, check);
      return rows.length === 0
        ? { bankTemplate, ok: false, reason: 'no_rows' }
        : { bankTemplate, ok: true, rows };
    }
    const bankTemplate =
      found === null ? {} : { bankTemplate: unusedTemplate(found.detection) };
    const mapping = input.mapping ?? suggestMapping(records[0] ?? []);
    if (mapping === null) {
      return { ok: false, reason: 'unknown_columns', ...bankTemplate };
    }
    const result = mapTable(
      read.table,
      { ...mapping, sheet: undefined },
      input.maxRows,
    );
    // Only the template knows that a positive value is a purchase: without
    // it, whoever refused it included, the holder tells each direction.
    return result.ok && found?.detection.template === 'nubank-card'
      ? { ...result, ...bankTemplate, rows: withoutDirection(result.rows) }
      : { ...result, ...bankTemplate };
  }

  public preview(
    input: Readonly<{ bytes: Uint8Array }>,
  ): StatementPreviewResult {
    const read = readTable(
      input.bytes,
      IMPORT_MAX_ROWS + IMPORT_MAPPING_MAX_HEADER_ROW,
    );
    if (!read.ok) return read;
    const sheets = read.table.sheets.map(previewSheet);
    // The whole file, as the upload will see it: a template may depend on
    // any of its rows.
    const found = detectCsvTemplate(
      read.table.sheets[0]?.rows.map(({ cells }) =>
        cells.map((cell) => cellText(cell)),
      ) ?? [],
    );
    return {
      ...(found === null
        ? {}
        : {
            bankTemplate: found.detection.known
              ? appliedTemplate(found.detection, nothingToCheck)
              : unusedTemplate(found.detection),
          }),
      ok: true,
      sheets,
      suggestedMapping: suggestMapping(sheets[0]?.columns ?? []),
    };
  }
}

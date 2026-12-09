import type {
  StatementParseInput,
  StatementParser,
  StatementParseResult,
  StatementPreviewResult,
} from '@seshat/application';
import {
  IMPORT_MAPPING_MAX_HEADER_ROW,
  type ImportFormat,
} from '@seshat/domain';

import {
  mapTable,
  previewSheet,
  suggestMapping,
} from '../table/column-mapping.js';
import { cellText } from '../table/statement-table.js';
import { XlsxWorkbook, type XlsxOpenFailure } from './xlsx-workbook.js';

/** Rows read per sheet for the preview: the header and five samples. */
const PREVIEW_ROWS = 6;

function openFailure(
  failure: XlsxOpenFailure,
): Readonly<{ ok: false; reason: 'unreadable_content' | 'unsafe_content' }> {
  return {
    ok: false,
    reason:
      failure.reason === 'unreadable_content' ||
      failure.reason === 'not_spreadsheet'
        ? 'unreadable_content'
        : 'unsafe_content',
  };
}

/**
 * XLSX statements (US-073, ADR-051): an in-house reader over `node:zlib`,
 * with ZIP limits, no macros and no formula evaluation. Without a mapping
 * the first sheet's header aliases suggest one.
 */
export class XlsxStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'xlsx';

  public parse(input: StatementParseInput): StatementParseResult {
    const opened = XlsxWorkbook.open(input.bytes);
    if (!opened.ok) return openFailure(opened);
    const { workbook } = opened;
    const mapping = input.mapping ?? null;
    const reference =
      mapping?.sheet === undefined
        ? workbook.sheets[0]
        : workbook.sheets.find((sheet) => sheet.name === mapping.sheet);
    if (reference === undefined) {
      return { ok: false, reason: 'unknown_columns' };
    }
    // One read of the sheet: a suggested mapping always uses header row 1.
    const headerRow = Math.min(
      mapping?.headerRow ?? 1,
      IMPORT_MAPPING_MAX_HEADER_ROW,
    );
    const read = workbook.readSheet(reference, input.maxRows + headerRow);
    if (!read.ok) return read;
    let applied = mapping;
    if (applied === null) {
      const header = read.sheet.rows[0];
      applied =
        header?.number === 1
          ? suggestMapping(header.cells.map(cellText), reference.name)
          : null;
      if (applied === null) return { ok: false, reason: 'unknown_columns' };
    }
    return mapTable(
      {
        commaSeparated: false,
        date1904: workbook.date1904,
        sheets: [read.sheet],
      },
      { ...applied, sheet: reference.name },
      input.maxRows,
    );
  }

  public preview(
    input: Readonly<{ bytes: Uint8Array }>,
  ): StatementPreviewResult {
    const opened = XlsxWorkbook.open(input.bytes);
    if (!opened.ok) return openFailure(opened);
    const sheets = [];
    for (const reference of opened.workbook.sheets) {
      const read = opened.workbook.readSheet(reference, PREVIEW_ROWS);
      if (!read.ok) return read;
      sheets.push(previewSheet(read.sheet));
    }
    const first = sheets[0];
    return {
      ok: true,
      sheets,
      suggestedMapping:
        first === undefined ? null : suggestMapping(first.columns, first.name),
    };
  }
}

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
    let mapping = input.mapping ?? null;
    if (mapping === null) {
      const first = workbook.sheets[0];
      if (first === undefined)
        return { ok: false, reason: 'unreadable_content' };
      const head = workbook.readSheet(first, 1);
      if (!head.ok) return head;
      const header = head.sheet.rows[0];
      mapping =
        header?.number === 1
          ? suggestMapping(header.cells.map(cellText), first.name)
          : null;
      if (mapping === null) return { ok: false, reason: 'unknown_columns' };
    }
    const reference =
      mapping.sheet === undefined
        ? workbook.sheets[0]
        : workbook.sheets.find((sheet) => sheet.name === mapping.sheet);
    if (reference === undefined)
      return { ok: false, reason: 'unknown_columns' };
    const read = workbook.readSheet(
      reference,
      input.maxRows +
        Math.min(mapping.headerRow, IMPORT_MAPPING_MAX_HEADER_ROW),
    );
    if (!read.ok) return read;
    return mapTable(
      {
        commaSeparated: false,
        date1904: workbook.date1904,
        sheets: [read.sheet],
      },
      { ...mapping, sheet: reference.name },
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

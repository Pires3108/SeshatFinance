import type { RawStatementRow } from '@seshat/domain';

import type { PdfDocumentText } from './pdf-document.js';

/** A row as a profile reads it; the row number is assigned afterwards. */
export type PdfStatementRow = Omit<RawStatementRow, 'rowNumber'> &
  Required<Pick<RawStatementRow, 'extraction'>>;

/**
 * Lines of a page that became no row: which ones, counted from the top,
 * never their text.
 */
export type PdfLeftOutLines = Readonly<{
  page: number;
  /** Labelled like a balance or a total, but may be a movement. */
  summary: readonly number[];
  /** Other lines that may be movements. */
  unmatched: readonly number[];
}>;

export type PdfLayoutReading = Readonly<{
  /** A movement table was recognized, even when it holds no rows. */
  recognized: boolean;
  /** In reading order: page, then position. */
  rows: readonly PdfStatementRow[];
  /** Only pages with such lines, in page order. */
  leftOut: readonly PdfLeftOutLines[];
}>;

/**
 * One way of reading a statement: the generic one, which the bank templates
 * of US-079 come before (`PdfBankTemplate`). A profile sees text and positions only, never the
 * file, and reports what it cannot tell as row issues instead of guessing.
 * A line that may be a movement becomes a row or is listed in `leftOut`.
 */
export interface PdfLayoutProfile {
  read(document: PdfDocumentText): PdfLayoutReading;
}

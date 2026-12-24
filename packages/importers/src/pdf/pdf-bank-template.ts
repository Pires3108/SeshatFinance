import type {
  ImportExtractionConfidence,
  StagedRowErrorCode,
} from '@seshat/domain';

import type {
  BalanceCheck,
  TemplateDetection,
} from '../bank-templates/bank-template.js';
import type { PdfDocumentText } from './pdf-document.js';
import type {
  PdfLayoutReading,
  PdfStatementRow,
} from './pdf-layout-profile.js';
import { linesOf, type PdfCell, type PdfLine } from './pdf-lines.js';
import { positionOf } from './pdf-position.js';
import {
  readMoney,
  resolveDate,
  UNKNOWN_CURRENCY,
  type PrintedDate,
  type PrintedMoney,
  type PrintedPeriod,
} from './pdf-values.js';

/** A document cut into lines once, for the detection and the reading. */
export type PrintedPages = readonly Readonly<{
  number: number;
  unreadable: boolean;
  lines: readonly PdfLine[];
}>[];

export type PdfTemplateReading = PdfLayoutReading &
  Readonly<{ check: BalanceCheck }>;

/**
 * One validated layout of an institution (US-079). It reads by position and
 * the printed balances, and follows the rule of every profile: a line that
 * may be a movement becomes a row or is listed in `leftOut`.
 */
export interface PdfBankTemplate {
  /** Null when the document is not from the institution. */
  detect(pages: PrintedPages): TemplateDetection | null;
  /** Null when the columns are not where the layout has them. */
  read(pages: PrintedPages): PdfTemplateReading | null;
}

export function printedPages(document: PdfDocumentText): PrintedPages {
  return document.pages.map((page) => ({
    lines: linesOf(page),
    number: page.number,
    unreadable: page.unreadable,
  }));
}

export type PlacedMoney = Readonly<{
  y: number;
  left: number;
  right: number;
  money: PrintedMoney;
  line: PdfLine;
}>;

export function placedMoney(cell: PdfCell, line: PdfLine): PlacedMoney | null {
  const money = readMoney(cell.text);
  return money === null
    ? null
    : { left: cell.left, line, money, right: cell.right, y: line.y };
}

/** Signed hundredths; a value without a sign is positive. */
export function signedHundredths(money: PrintedMoney): bigint {
  const size = BigInt(money.digits.replace('.', ''));
  return money.sign === 'minus' ? -size : size;
}

/** `-1234` as `-12.34`. */
export function decimalOf(value: bigint): string {
  const digits = (value < 0n ? -value : value).toString().padStart(3, '0');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export type TemplateRow = Readonly<{
  page: number;
  y: number;
  left: number;
  date: PrintedDate | null;
  /** The date came from a day heading, not from the row's own line. */
  datedByHeading: boolean;
  /** Signed hundredths; null when no value can be told to be its own. */
  amount: bigint | null;
  /** Null when no currency is printed. */
  currency: string | null;
  /** The value is drawn off the line of the row. */
  displaced: boolean;
  /** The printed balances or totals do not match around it, or its text is not surely its own. */
  doubtful: boolean;
  description: string;
  externalId: string | null;
  issues: readonly StagedRowErrorCode[];
}>;

export function statementRow(
  row: TemplateRow,
  periods: readonly PrintedPeriod[],
): PdfStatementRow {
  const issues = new Set(row.issues);
  const date = row.date === null ? null : resolveDate(row.date, periods);
  if (date === null) issues.add('ambiguous_date');
  if (row.amount === null) issues.add('ambiguous_amount');
  else if (row.currency === null || row.currency === UNKNOWN_CURRENCY) {
    issues.add('ambiguous_currency');
  }
  const confidence: ImportExtractionConfidence =
    issues.size > 0 || row.doubtful
      ? 'low'
      : row.displaced || row.datedByHeading || date?.derived === true
        ? 'medium'
        : 'high';
  return {
    amount: row.amount === null ? null : decimalOf(row.amount),
    currency: row.currency === UNKNOWN_CURRENCY ? null : row.currency,
    date: date?.iso ?? null,
    description: row.description,
    externalId: row.externalId,
    extraction: {
      confidence,
      page: row.page,
      x: positionOf(row.left),
      y: positionOf(row.y),
    },
    ...(issues.size === 0 ? {} : { issues: [...issues] }),
  };
}

/** Lines of a wrapped text, without a space inside a cut `S.A.` or CNPJ. */
export function joinWrapped(lines: readonly string[]): string {
  return lines.reduce(
    (text, line) =>
      text === ''
        ? line
        : line.startsWith('/') ||
            (/\bS\.$/u.test(text) && line.startsWith('A.'))
          ? `${text}${line}`
          : `${text} ${line}`,
    '',
  );
}

export function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((one, other) => one - other);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}

/** The usual text height, for distances measured in lines. */
export function lineHeight(pages: PrintedPages): number {
  return (
    median(pages.flatMap(({ lines }) => lines.map(({ height }) => height))) ??
    10
  );
}

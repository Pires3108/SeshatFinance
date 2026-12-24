import type {
  StatementParseResult,
  StatementSheetPreview,
} from '@seshat/application';
import {
  IMPORT_MAPPING_VERSION,
  type ImportMapping,
  type ImportMappingColumnKey,
  type ImportMappingDateFormat,
  type RawStatementRow,
  type StagedRowErrorCode,
  type StagedRowErrorField,
  type StagedRowIssue,
} from '@seshat/domain';

import {
  cellText,
  isBlankRow,
  type StatementTable,
  type TableCell,
  type TableRow,
  type TableSheet,
} from './statement-table.js';

/**
 * Documented header aliases (pt-BR and English), compared without case,
 * accents or repeated spaces. The first matching column wins.
 */
export const csvHeaderAliases: Readonly<
  Record<string, ImportMappingColumnKey>
> = {
  amount: 'amount',
  contraparte: 'counterparty',
  credit: 'credit',
  credito: 'credit',
  data: 'date',
  'data de lancamento': 'date',
  'data lancamento': 'date',
  date: 'date',
  debit: 'debit',
  debito: 'debit',
  descricao: 'description',
  description: 'description',
  favorecido: 'counterparty',
  fitid: 'externalId',
  historico: 'description',
  id: 'externalId',
  identificador: 'externalId',
  memo: 'description',
  payee: 'counterparty',
  tipo: 'kind',
  type: 'kind',
  valor: 'amount',
  value: 'amount',
};

export const kindAliases: Readonly<Record<string, 'income' | 'expense'>> = {
  c: 'income',
  credit: 'income',
  credito: 'income',
  d: 'expense',
  debit: 'expense',
  debito: 'expense',
  despesa: 'expense',
  expense: 'expense',
  income: 'income',
  receita: 'income',
};

/** Lower case, no accents, single spaces. */
export function normalizeLabel(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

export type CsvDecimalConvention = 'dot' | 'pt-BR' | 'unknown';

const ptBrAmount = /^\d{1,3}(?:\.\d{3})*(?:,\d+)?$|^\d+(?:,\d+)?$/u;
const dotAmount = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$/u;
const integerAmount = /^\d+$/u;
const commaDecimal = /^(?:\d{1,3}(?:\.\d{3})+|\d+),\d+$/u;
const shortDotDecimal = /^\d+\.\d{1,2}$/u;

function compactAmount(cell: string | undefined): {
  raw: string;
  sign: string;
  digits: string;
} {
  const raw = cell?.trim() ?? '';
  const compact = raw.replace(/R\$/u, '').replace(/\s/gu, '');
  return {
    digits: /^[+-]/u.test(compact) ? compact.slice(1) : compact,
    raw,
    sign: compact.startsWith('-') ? '-' : '',
  };
}

/**
 * One decimal convention per file. pt-BR when any amount uses a comma
 * decimal (or `.ddd,`); dot when any amount ends in `.d` or `.dd`, or when
 * the file is comma-separated and no amount uses a comma decimal. Mixed or
 * missing evidence is `unknown`: only integers are read then, so a lone
 * `1.234` is never guessed.
 */
export function detectCsvDecimalConvention(
  cells: readonly (string | undefined)[],
  delimiter: ',' | ';' | '\t',
): CsvDecimalConvention {
  const digits = cells.map((cell) => compactAmount(cell).digits);
  const ptBr = digits.some((value) => commaDecimal.test(value));
  const shortDot = digits.some((value) => shortDotDecimal.test(value));
  if (ptBr && shortDot) return 'unknown';
  if (ptBr) return 'pt-BR';
  if (shortDot || delimiter === ',') return 'dot';
  return 'unknown';
}

/**
 * Normalizes one amount under the file convention. Anything that does not
 * fit it (including formulas such as `=1+1`) is passed through unchanged
 * and rejected by the domain.
 */
export function normalizeCsvAmount(
  cell: string | undefined,
  convention: CsvDecimalConvention,
): string | null {
  const { raw, sign, digits } = compactAmount(cell);
  if (raw.length === 0) return null;
  if (convention === 'pt-BR' && ptBrAmount.test(digits)) {
    return `${sign}${digits.replaceAll('.', '').replace(',', '.')}`;
  }
  if (convention === 'dot' && dotAmount.test(digits)) {
    return `${sign}${digits.replaceAll(',', '')}`;
  }
  if (convention === 'unknown' && integerAmount.test(digits)) {
    return `${sign}${digits}`;
  }
  return raw;
}

/** Accepts `dd/mm/yyyy` and ISO `yyyy-mm-dd`; returns others unchanged. */
export function normalizeCsvDate(cell: string | undefined): string | null {
  const raw = cell?.trim() ?? '';
  if (raw.length === 0) return null;
  const brazilian = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(raw);
  if (brazilian !== null) {
    return `${brazilian[3] ?? ''}-${brazilian[2] ?? ''}-${brazilian[1] ?? ''}`;
  }
  return raw;
}

const plainDecimal = /^-?\d+(?:\.\d+)?$/u;
const zeroDecimal = /^-?0+(?:\.0+)?$/u;

export type AmountReading = Readonly<{
  amount: string | null;
  issues: readonly StagedRowErrorCode[];
}>;

/** Unsigned form of a normalized amount, or null when it is not a number. */
function unsigned(amount: string | null): string | null {
  if (amount === null || !plainDecimal.test(amount)) return null;
  return amount.startsWith('-') ? amount.slice(1) : amount;
}

/**
 * Debit and credit columns: the one that holds a non-zero value gives the
 * amount (debit is an expense). Both filled is `conflicting_amount`.
 */
export function readDebitCredit(
  debit: string | null,
  credit: string | null,
): AmountReading {
  const filled = (value: string | null): boolean =>
    value !== null && !zeroDecimal.test(value);
  if (filled(debit) && filled(credit)) {
    return { amount: null, issues: ['conflicting_amount'] };
  }
  const value = filled(debit) ? debit : filled(credit) ? credit : null;
  if (value === null) {
    // Only zeros (or nothing): let the domain report zero or missing.
    return { amount: debit ?? credit, issues: [] };
  }
  const magnitude = unsigned(value);
  if (magnitude === null) return { amount: null, issues: ['invalid_amount'] };
  if (value === debit) return { amount: `-${magnitude}`, issues: [] };
  // A negative credit is not an income; it is never guessed.
  if (value.startsWith('-')) {
    return { amount: null, issues: ['invalid_amount'] };
  }
  return { amount: magnitude, issues: [] };
}

/**
 * A `tipo`/`type` column gives the sign of an unsigned amount; an empty
 * cell keeps the amount's own sign. A negative amount marked as income is
 * `conflicting_kind`; the sign is never flipped silently.
 */
export function applyKind(
  amount: string | null,
  kindCell: string | undefined,
): AmountReading {
  const label = normalizeLabel(kindCell ?? '');
  if (label.length === 0) return { amount, issues: [] };
  const kind = kindAliases[label];
  if (kind === undefined) return { amount, issues: ['invalid_kind'] };
  const magnitude = unsigned(amount);
  if (magnitude === null) return { amount, issues: [] };
  if (kind === 'income' && amount?.startsWith('-') === true) {
    return { amount, issues: ['conflicting_kind'] };
  }
  return {
    amount: kind === 'expense' ? `-${magnitude}` : magnitude,
    issues: [],
  };
}

/**
 * A spreadsheet number (`<v>` text, possibly with an exponent) as a plain
 * decimal string, rounded to 15 significant digits like Excel shows it, so
 * binary artefacts such as `82.349999999999994` read as `82.35`. String
 * math only; null when it is not a number or the exponent is extreme.
 */
export function normalizeSpreadsheetNumber(value: string): string | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/u.exec(
    value.trim(),
  );
  if (match === null) return null;
  const [, sign = '', integer = '', fraction = '', exponentText = '0'] = match;
  if (integer.length === 0 && fraction.length === 0) return null;
  const exponent = Number.parseInt(exponentText, 10);
  if (Math.abs(exponent) > 40) return null;
  let digits = `${integer}${fraction}`;
  let point = integer.length + exponent;
  while (digits.length > 1 && digits.startsWith('0')) {
    digits = digits.slice(1);
    point -= 1;
  }
  if (/^0*$/u.test(digits)) return '0';
  if (digits.length > 15) {
    const roundUp = digits.charCodeAt(15) - 48 >= 5;
    digits = digits.slice(0, 15);
    if (roundUp) {
      const incremented = (BigInt(digits) + 1n).toString();
      if (incremented.length > digits.length) point += 1;
      digits = incremented.slice(0, 15);
    }
  }
  let text: string;
  if (point <= 0) text = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) {
    text = `${digits}${'0'.repeat(point - digits.length)}`;
  } else text = `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (text.includes('.')) text = text.replace(/\.?0+$/u, '');
  return `${sign === '-' ? '-' : ''}${text}`;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear =
    Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function civilFromDays(days: number): string {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36524) -
      Math.floor(dayOfEra / 146096)) /
      365,
  );
  const dayOfYear =
    dayOfEra -
    (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPart = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPart + 2) / 5) + 1;
  const month = monthPart < 10 ? monthPart + 3 : monthPart - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  const pad = (value: number, size: number): string =>
    String(value).padStart(size, '0');
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

const MAX_DATE_SERIAL = 2_958_465; // 9999-12-31
const DAY_1900_EPOCH_BEFORE_LEAP_BUG = daysFromCivil(1899, 12, 31);
const DAY_1900_EPOCH = daysFromCivil(1899, 12, 30);
const DAY_1904_EPOCH = daysFromCivil(1904, 1, 1);

/**
 * A spreadsheet date serial as a civil date, with integer day arithmetic
 * only (no time zone can shift it). The 1900 system keeps Excel's leap-year
 * bug: serial 60 (the fictitious 1900-02-29) is not a date. The fraction
 * (time of day) is ignored. Null when out of range.
 */
export function spreadsheetSerialToCivilDate(
  value: string,
  date1904: boolean,
): string | null {
  const match = /^(\d{1,7})(?:\.\d+)?$/u.exec(value.trim());
  if (match === null) return null;
  const serial = Number.parseInt(match[1] ?? '', 10);
  if (serial > MAX_DATE_SERIAL) return null;
  if (date1904) return civilFromDays(DAY_1904_EPOCH + serial);
  if (serial < 1 || serial === 60) return null;
  return civilFromDays(
    serial < 60
      ? DAY_1900_EPOCH_BEFORE_LEAP_BUG + serial
      : DAY_1900_EPOCH + serial,
  );
}

/** A text date under the mapping's format; others pass through unchanged. */
export function normalizeMappedDate(
  value: string,
  format: ImportMappingDateFormat,
): string | null {
  const raw = value.trim();
  if (raw.length === 0) return null;
  if (format === 'auto') return normalizeCsvDate(raw);
  const pad = (part: string | undefined): string =>
    (part ?? '').padStart(2, '0');
  if (format === 'yyyy-mm-dd') {
    const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/u.exec(raw);
    return match === null
      ? raw
      : `${match[1] ?? ''}-${pad(match[2])}-${pad(match[3])}`;
  }
  const match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/u.exec(raw);
  if (match === null) return raw;
  const [day, month] =
    format === 'dd/mm/yyyy' ? [match[1], match[2]] : [match[2], match[1]];
  return `${match[3] ?? ''}-${pad(month)}-${pad(day)}`;
}

const issueFields: Readonly<
  Record<ImportMappingColumnKey, StagedRowErrorField>
> = {
  amount: 'amount',
  counterparty: 'counterpartyName',
  credit: 'amount',
  date: 'date',
  debit: 'amount',
  description: 'description',
  externalId: 'externalId',
  kind: 'kind',
};

/**
 * A mapping from the first row's labels through the documented aliases;
 * null without date, description and an amount (or debit and credit).
 */
export function suggestMapping(
  header: readonly string[],
  sheet?: string,
): ImportMapping | null {
  const columns: Partial<Record<ImportMappingColumnKey, number>> = {};
  header.forEach((label, index) => {
    const key = csvHeaderAliases[normalizeLabel(label)];
    if (key !== undefined && columns[key] === undefined && index < 100) {
      columns[key] = index;
    }
  });
  const { date, description } = columns;
  if (date === undefined || description === undefined) return null;
  if (columns.amount !== undefined) {
    delete columns.debit;
    delete columns.credit;
  } else if (columns.debit === undefined || columns.credit === undefined) {
    return null;
  } else delete columns.kind;
  return {
    columns: { ...columns, date, description },
    dateFormat: 'auto',
    decimalConvention: 'auto',
    headerRow: 1,
    ...(sheet === undefined ? {} : { sheet }),
    version: IMPORT_MAPPING_VERSION,
  };
}

/** Header labels of row 1 and up to five sample rows, as text. */
/** Columns used by any of the rows: a blank header cell still counts. */
function widthOf(rows: readonly (TableRow | undefined)[]): number {
  return rows.reduce(
    (width, row) => Math.max(width, row?.cells.length ?? 0),
    0,
  );
}

/**
 * Header labels and samples, all as wide as the widest row: a column with
 * data but a blank header has the label `''` (the UI names it by position).
 */
export function previewSheet(sheet: TableSheet): StatementSheetPreview {
  const header = sheet.rows.find((row) => row.number === 1);
  const samples = sheet.rows.filter((row) => row.number > 1).slice(0, 5);
  const width = widthOf([header, ...samples]);
  const texts = (row: TableRow | undefined): string[] =>
    Array.from({ length: width }, (_, index) => cellText(row?.cells[index]));
  return {
    columns: texts(header),
    name: sheet.name,
    sampleRows: samples.map(texts),
  };
}

function columnsOf(mapping: ImportMapping): number[] {
  return Object.values(mapping.columns);
}

/**
 * Turns the mapped sheet into raw rows (RF-076). Formula cells in a mapped
 * column are `formula_cell` on that field and never evaluated; spreadsheet
 * numbers and date serials are read exactly; text follows the CSV rules.
 */
export function mapTable(
  table: StatementTable,
  mapping: ImportMapping,
  maxRows: number,
  /** False when a value without a kind does not tell its direction. */
  signTells = true,
): StatementParseResult {
  const sheet =
    mapping.sheet === undefined
      ? table.sheets[0]
      : table.sheets.find((item) => item.name === mapping.sheet);
  if (sheet === undefined) return { ok: false, reason: 'unknown_columns' };
  const header = sheet.rows.find((row) => row.number === mapping.headerRow);
  const data = sheet.rows.filter(
    (row) => row.number > mapping.headerRow && !isBlankRow(row),
  );
  // A mapped column must exist in the header or in the data rows.
  const width = widthOf([header, ...data]);
  if (columnsOf(mapping).some((index) => index >= width)) {
    return { ok: false, reason: 'unknown_columns' };
  }
  if (data.length > maxRows || sheet.overflow) {
    return { ok: false, reason: 'too_many_rows' };
  }
  if (data.length === 0) return { ok: false, reason: 'no_rows' };

  const cell = (
    row: TableRow,
    key: ImportMappingColumnKey,
  ): TableCell | undefined => {
    const index = mapping.columns[key];
    return index === undefined ? undefined : row.cells[index];
  };
  const amountKeys: readonly ImportMappingColumnKey[] =
    mapping.columns.amount === undefined ? ['debit', 'credit'] : ['amount'];
  const convention: CsvDecimalConvention =
    mapping.decimalConvention === 'auto'
      ? detectCsvDecimalConvention(
          data.flatMap((row) =>
            amountKeys
              .map((key) => cell(row, key))
              .filter((item) => item !== undefined && !item.numeric)
              .map((item) => item?.text),
          ),
          table.commaSeparated ? ',' : ';',
        )
      : mapping.decimalConvention === 'dot'
        ? 'dot'
        : 'pt-BR';
  const amountOf = (item: TableCell | undefined): string | null => {
    if (item === undefined || item.text.trim() === '') return null;
    if (item.numeric) return normalizeSpreadsheetNumber(item.text) ?? item.text;
    return normalizeCsvAmount(item.text, convention);
  };
  const dateOf = (item: TableCell | undefined): string | null => {
    if (item === undefined) return null;
    if (item.numeric) {
      return (
        spreadsheetSerialToCivilDate(item.text, table.date1904) ?? item.text
      );
    }
    return normalizeMappedDate(item.text, mapping.dateFormat);
  };
  const textOf = (key: ImportMappingColumnKey, row: TableRow): string | null =>
    mapping.columns[key] === undefined ? null : cellText(cell(row, key));

  const rows = data.map((row, index): RawStatementRow => {
    const formulaIssues: StagedRowIssue[] = [];
    for (const key of Object.keys(
      mapping.columns,
    ) as ImportMappingColumnKey[]) {
      if (cell(row, key)?.formula === true) {
        formulaIssues.push({ code: 'formula_cell', field: issueFields[key] });
      }
    }
    const reading =
      mapping.columns.amount === undefined
        ? readDebitCredit(
            amountOf(cell(row, 'debit')),
            amountOf(cell(row, 'credit')),
          )
        : applyKind(
            amountOf(cell(row, 'amount')),
            textOf('kind', row) ?? undefined,
          );
    const issues: StagedRowIssue[] = [...formulaIssues, ...reading.issues];
    // A kind or the debit and credit columns state it; a sign alone may not.
    if (
      !signTells &&
      mapping.columns.amount !== undefined &&
      normalizeLabel(textOf('kind', row) ?? '') === ''
    ) {
      issues.push('ambiguous_sign');
    }
    return {
      amount: reading.amount,
      counterpartyName: textOf('counterparty', row),
      date: dateOf(cell(row, 'date')),
      description: textOf('description', row),
      externalId: textOf('externalId', row),
      rowNumber: index + 1,
      ...(issues.length === 0 ? {} : { issues }),
    };
  });
  return { ok: true, rows };
}

import type {
  StatementParser,
  StatementParseResult,
} from '@seshat/application';
import type {
  ImportFormat,
  RawStatementRow,
  StagedRowErrorCode,
} from '@seshat/domain';
import { parse } from 'csv-parse/sync';

const MAX_RECORD_BYTES = 64 * 1024;

type ColumnKey =
  | 'date'
  | 'description'
  | 'amount'
  | 'debit'
  | 'credit'
  | 'kind'
  | 'externalId'
  | 'counterpartyName';

/**
 * Documented header aliases (pt-BR and English), compared without case,
 * accents or repeated spaces. The first matching column wins.
 */
export const csvHeaderAliases: Readonly<Record<string, ColumnKey>> = {
  amount: 'amount',
  contraparte: 'counterpartyName',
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
  favorecido: 'counterpartyName',
  fitid: 'externalId',
  historico: 'description',
  id: 'externalId',
  identificador: 'externalId',
  memo: 'description',
  payee: 'counterpartyName',
  tipo: 'kind',
  type: 'kind',
  valor: 'amount',
  value: 'amount',
};

const kindAliases: Readonly<Record<string, 'income' | 'expense'>> = {
  c: 'income',
  credit: 'income',
  credito: 'income',
  d: 'expense',
  debit: 'expense',
  debito: 'expense',
  despesa: 'expense',
  receita: 'income',
};

export type CsvDelimiter = ',' | ';' | '\t';

/** Decodes UTF-8 (with or without BOM), falling back to Windows-1252. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Lower case, no accents, single spaces. */
function normalizeLabel(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The delimiter most used in the header line outside quotes. Ties prefer
 * tab, then `;`; a header without any is `,`.
 */
export function detectCsvDelimiter(text: string): CsvDelimiter {
  const counts: Record<CsvDelimiter, number> = { '\t': 0, ',': 0, ';': 0 };
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (character === '\n' || character === '\r') break;
    else if (character === '\t' || character === ';' || character === ',') {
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

export type CsvDecimalConvention = 'dot' | 'pt-BR' | 'unknown';

const ptBrAmount = /^\d{1,3}(?:\.\d{3})*(?:,\d+)?$|^\d+(?:,\d+)?$/u;
const dotAmount = /^\d+(?:\.\d+)?$/u;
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
  delimiter: CsvDelimiter,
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
    return `${sign}${digits}`;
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

type AmountReading = Readonly<{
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
function readDebitCredit(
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
function applyKind(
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
 * CSV statements (ADR-051, US-072): `,`, `;` or tab separated, UTF-8 (with
 * or without BOM) or Windows-1252, header aliases in pt-BR and English, a
 * single amount column (optionally signed by a type column) or debit and
 * credit columns, and one decimal convention per file. Cells are plain
 * text; nothing is evaluated. A header without the date, description and
 * amount columns is `unknown_columns` (mapping comes with US-073).
 */
export class CsvStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'csv';

  public parse(
    input: Readonly<{ bytes: Uint8Array; maxRows: number }>,
  ): StatementParseResult {
    const text = decode(input.bytes).replace(/^\ufeff/u, '');
    const delimiter = detectCsvDelimiter(text);
    let records: string[][];
    try {
      records = parse(text, {
        bom: true,
        delimiter,
        max_record_size: MAX_RECORD_BYTES,
        relax_column_count: true,
        skip_empty_lines: true,
        to: input.maxRows + 2,
        trim: true,
      });
    } catch {
      return { ok: false, reason: 'unreadable_content' };
    }
    const [header, ...data] = records;
    if (header === undefined) return { ok: false, reason: 'no_rows' };
    const columns = new Map<ColumnKey, number>();
    header.forEach((name, index) => {
      const key = csvHeaderAliases[normalizeLabel(name)];
      if (key !== undefined && !columns.has(key)) columns.set(key, index);
    });
    const hasAmount =
      columns.has('amount') || columns.has('debit') || columns.has('credit');
    if (!columns.has('date') || !columns.has('description') || !hasAmount) {
      return { ok: false, reason: 'unknown_columns' };
    }
    if (data.length > input.maxRows) {
      return { ok: false, reason: 'too_many_rows' };
    }
    if (data.length === 0) return { ok: false, reason: 'no_rows' };
    const cell = (record: string[], key: ColumnKey): string | undefined => {
      const index = columns.get(key);
      return index === undefined ? undefined : record[index];
    };
    const amountKeys: readonly ColumnKey[] = columns.has('amount')
      ? ['amount']
      : ['debit', 'credit'];
    const convention = detectCsvDecimalConvention(
      data.flatMap((record) => amountKeys.map((key) => cell(record, key))),
      delimiter,
    );
    const rows = data.map((record, index): RawStatementRow => {
      const reading = columns.has('amount')
        ? applyKind(
            normalizeCsvAmount(cell(record, 'amount'), convention),
            cell(record, 'kind'),
          )
        : readDebitCredit(
            normalizeCsvAmount(cell(record, 'debit'), convention),
            normalizeCsvAmount(cell(record, 'credit'), convention),
          );
      return {
        amount: reading.amount,
        counterpartyName: cell(record, 'counterpartyName') ?? null,
        date: normalizeCsvDate(cell(record, 'date')),
        description: cell(record, 'description') ?? null,
        externalId: cell(record, 'externalId') ?? null,
        rowNumber: index + 1,
        ...(reading.issues.length === 0 ? {} : { issues: reading.issues }),
      };
    });
    return { ok: true, rows };
  }
}

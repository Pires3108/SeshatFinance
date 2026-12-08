import type {
  StatementParser,
  StatementParseResult,
} from '@seshat/application';
import type { ImportFormat, RawStatementRow } from '@seshat/domain';
import { parse } from 'csv-parse/sync';

const MAX_RECORD_BYTES = 64 * 1024;

type ColumnKey =
  'date' | 'description' | 'amount' | 'externalId' | 'counterpartyName';

const headerAliases: Readonly<Record<string, ColumnKey>> = {
  contraparte: 'counterpartyName',
  data: 'date',
  descricao: 'description',
  favorecido: 'counterpartyName',
  id: 'externalId',
  identificador: 'externalId',
  valor: 'amount',
};
const requiredColumns: readonly ColumnKey[] = ['date', 'description', 'amount'];

/** Decodes UTF-8 (with or without BOM), falling back to Windows-1252. */
function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function normalizeHeader(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();
}

function delimiterOf(text: string): ',' | ';' {
  const firstLine = text.slice(0, text.search(/\r?\n|$/u));
  const semicolons = firstLine.split(';').length - 1;
  const commas = firstLine.split(',').length - 1;
  return semicolons > 0 && semicolons >= commas ? ';' : ',';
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
  delimiter: ',' | ';',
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

/**
 * Minimal CSV reader for US-071 (ADR-051): header `data,descricao,valor`
 * (or `;`-separated), optional `identificador` and `favorecido`. Cells are
 * plain text; nothing is evaluated.
 */
export class CsvStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'csv';

  public parse(
    input: Readonly<{ bytes: Uint8Array; maxRows: number }>,
  ): StatementParseResult {
    const text = decode(input.bytes).replace(/^\ufeff/u, '');
    const delimiter = delimiterOf(text);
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
      const key = headerAliases[normalizeHeader(name)];
      if (key !== undefined && !columns.has(key)) columns.set(key, index);
    });
    if (requiredColumns.some((key) => !columns.has(key))) {
      return { ok: false, reason: 'unrecognized_layout' };
    }
    if (data.length > input.maxRows) {
      return { ok: false, reason: 'too_many_rows' };
    }
    if (data.length === 0) return { ok: false, reason: 'no_rows' };
    const cell = (record: string[], key: ColumnKey): string | undefined => {
      const index = columns.get(key);
      return index === undefined ? undefined : record[index];
    };
    const convention = detectCsvDecimalConvention(
      data.map((record) => cell(record, 'amount')),
      delimiter,
    );
    const rows = data.map((record, index): RawStatementRow => ({
      amount: normalizeCsvAmount(cell(record, 'amount'), convention),
      counterpartyName: cell(record, 'counterpartyName') ?? null,
      date: normalizeCsvDate(cell(record, 'date')),
      description: cell(record, 'description') ?? null,
      externalId: cell(record, 'externalId') ?? null,
      rowNumber: index + 1,
    }));
    return { ok: true, rows };
  }
}

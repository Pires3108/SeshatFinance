/**
 * Column mapping for tabular statements (CSV, XLSX), US-073 / RF-076. Columns
 * are 0-based indexes; the header row is 1-based. A mapping never holds
 * values from the statement, only positions and reading conventions.
 */

export const IMPORT_MAPPING_VERSION = 1;
export const IMPORT_MAPPING_MAX_COLUMNS = 100;
export const IMPORT_MAPPING_MAX_HEADER_ROW = 100;
export const IMPORT_MAPPING_SHEET_MAX_LENGTH = 100;

export const importMappingDecimalConventions = [
  'auto',
  'pt-BR',
  'dot',
] as const;
export type ImportMappingDecimalConvention =
  (typeof importMappingDecimalConventions)[number];

export const importMappingDateFormats = [
  'auto',
  'dd/mm/yyyy',
  'yyyy-mm-dd',
  'mm/dd/yyyy',
] as const;
export type ImportMappingDateFormat = (typeof importMappingDateFormats)[number];

export const importMappingColumnKeys = [
  'date',
  'description',
  'amount',
  'debit',
  'credit',
  'kind',
  'externalId',
  'counterparty',
] as const;
export type ImportMappingColumnKey = (typeof importMappingColumnKeys)[number];

export type ImportMappingColumns = Readonly<
  Partial<Record<ImportMappingColumnKey, number>> & {
    date: number;
    description: number;
  }
>;

export type ImportMapping = Readonly<{
  version: typeof IMPORT_MAPPING_VERSION;
  /** Sheet name (XLSX); the first sheet when absent. */
  sheet?: string | undefined;
  headerRow: number;
  columns: ImportMappingColumns;
  decimalConvention: ImportMappingDecimalConvention;
  dateFormat: ImportMappingDateFormat;
}>;

export class InvalidImportMappingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidImportMappingError';
  }
}

type JsonRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: JsonRecord, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function columnIndex(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < IMPORT_MAPPING_MAX_COLUMNS
  );
}

/**
 * Validates an untrusted mapping and returns it in canonical form. Requires
 * date, description and either `amount` or both `debit` and `credit`; each
 * column is used once.
 */
export function parseImportMapping(value: unknown): ImportMapping {
  const fail = (message: string): never => {
    throw new InvalidImportMappingError(message);
  };
  if (!isRecord(value)) return fail('Mapping must be an object.');
  if (
    !onlyKeys(value, [
      'version',
      'sheet',
      'headerRow',
      'columns',
      'decimalConvention',
      'dateFormat',
    ])
  ) {
    fail('Mapping has unknown keys.');
  }
  if (value.version !== IMPORT_MAPPING_VERSION) {
    fail('Unsupported mapping version.');
  }
  const { sheet, headerRow, columns, decimalConvention, dateFormat } = value;
  if (
    sheet !== undefined &&
    (typeof sheet !== 'string' ||
      sheet.trim().length === 0 ||
      Array.from(sheet).length > IMPORT_MAPPING_SHEET_MAX_LENGTH)
  ) {
    fail('Invalid sheet name.');
  }
  if (
    typeof headerRow !== 'number' ||
    !Number.isInteger(headerRow) ||
    headerRow < 1 ||
    headerRow > IMPORT_MAPPING_MAX_HEADER_ROW
  ) {
    fail('Invalid header row.');
  }
  if (
    !importMappingDecimalConventions.some((item) => item === decimalConvention)
  ) {
    fail('Invalid decimal convention.');
  }
  if (!importMappingDateFormats.some((item) => item === dateFormat)) {
    fail('Invalid date format.');
  }
  if (!isRecord(columns) || !onlyKeys(columns, importMappingColumnKeys)) {
    return fail('Invalid columns.');
  }
  const mapped: Partial<Record<ImportMappingColumnKey, number>> = {};
  for (const key of importMappingColumnKeys) {
    const index = columns[key];
    if (index === undefined) continue;
    if (!columnIndex(index)) fail('Invalid column index.');
    mapped[key] = index as number;
  }
  const { date, description } = mapped;
  if (date === undefined || description === undefined) {
    return fail('Date and description columns are required.');
  }
  const hasDebit = mapped.debit !== undefined;
  const hasCredit = mapped.credit !== undefined;
  const amountForm =
    mapped.amount === undefined
      ? hasDebit && hasCredit
      : !hasDebit && !hasCredit;
  if (!amountForm) fail('Map either amount or both debit and credit.');
  const used = Object.values(mapped);
  if (new Set(used).size !== used.length) fail('A column is mapped twice.');

  const canonicalColumns: Partial<Record<ImportMappingColumnKey, number>> = {};
  for (const key of importMappingColumnKeys) {
    const index = mapped[key];
    if (index !== undefined) canonicalColumns[key] = index;
  }
  return {
    columns: { ...canonicalColumns, date, description },
    dateFormat: dateFormat as ImportMappingDateFormat,
    decimalConvention: decimalConvention as ImportMappingDecimalConvention,
    headerRow: headerRow as number,
    ...(sheet === undefined ? {} : { sheet: (sheet as string).trim() }),
    version: IMPORT_MAPPING_VERSION,
  };
}

/** Stable JSON (sorted keys) for idempotency payloads and storage. */
export function canonicalImportMappingJson(mapping: ImportMapping): string {
  return JSON.stringify(sortKeys(mapping));
}

function sortKeys(value: unknown): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, sortKeys(value[key])]),
  );
}

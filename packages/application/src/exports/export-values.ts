import { CivilDate, InvalidCivilDateError } from '@seshat/domain';

/** Exact decimal text plus an ISO 4217 code; never a JavaScript number. */
export type ExportMoney = Readonly<{ amount: string; currency: string }>;

/** A nested document with the same value rules as the top-level fields. */
export type ExportJson =
  | string
  | number
  | boolean
  | null
  | readonly ExportJson[]
  | Readonly<{ [key: string]: ExportJson }>;

export type ExportValue = ExportJson;

/**
 * How a field is validated and written. Only `text` holds free text, so only
 * `text` gets the spreadsheet formula protection in CSV; `code` is a closed
 * vocabulary or technical token that cannot start a formula.
 */
export type ExportFieldKind =
  | 'uuid'
  | 'uuid_list'
  | 'text'
  | 'code'
  | 'code_list'
  | 'zone'
  | 'money'
  | 'decimal'
  | 'integer'
  | 'boolean'
  | 'date'
  | 'month'
  | 'instant'
  | 'document';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const DECIMAL = /^-?\d+(?:\.\d+)?$/u;
const CURRENCY = /^[A-Z]{3}$/u;
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/u;
const ZONE = /^[A-Za-z][A-Za-z0-9_+/-]*$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export function isExportUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function isExportMoney(value: unknown): value is ExportMoney {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).sort().join() === 'amount,currency' &&
    matches(value.amount, DECIMAL) &&
    matches(value.currency, CURRENCY)
  );
}

export function isExportCivilDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    CivilDate.parse(value);
    return true;
  } catch (error) {
    if (error instanceof InvalidCivilDateError) return false;
    throw error;
  }
}

const validators: Readonly<
  Record<ExportFieldKind, (value: unknown) => boolean>
> = {
  boolean: (value) => typeof value === 'boolean',
  code: (value) => matches(value, CODE),
  code_list: (value) => isListOf(value, (item) => matches(item, CODE)),
  date: isExportCivilDate,
  decimal: (value) => matches(value, DECIMAL),
  document: (value) => value !== null && isJson(value),
  instant: isInstant,
  integer: (value) => Number.isSafeInteger(value),
  money: isExportMoney,
  month: (value) => matches(value, MONTH),
  text: (value) => typeof value === 'string',
  uuid: isExportUuid,
  uuid_list: (value) => isListOf(value, isExportUuid),
  zone: (value) => matches(value, ZONE),
};

/** Whether a non-null value has the exact shape of its field kind. */
export function isExportValue(value: unknown, kind: ExportFieldKind): boolean {
  return validators[kind](value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isListOf(value: unknown, item: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(item);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInstant(value: unknown): boolean {
  if (!matches(value, INSTANT)) return false;
  const at = Date.parse(value);
  return !Number.isNaN(at) && new Date(at).toISOString() === value;
}

function isJson(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(isJson);
  return isRecord(value) && Object.values(value).every(isJson);
}

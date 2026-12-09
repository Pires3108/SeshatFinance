import { CivilDate } from '../calendar/civil-date.js';
import type { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import type { TransactionKind } from '../transactions/transaction.js';
import {
  IMPORT_COUNTERPARTY_NAME_MAX_LENGTH,
  IMPORT_DESCRIPTION_MAX_LENGTH,
  IMPORT_EXTERNAL_ID_MAX_LENGTH,
  IMPORT_MAX_ROWS,
} from './import-limits.js';

/**
 * Each code names one field, the reason and the suggested action, so it can
 * be shown and logged without any value from the file (RF-077, RN-044).
 */
const stagedRowErrorCatalog = {
  missing_date: { action: 'provide_value', field: 'date' },
  invalid_date: { action: 'fix_format', field: 'date' },
  missing_amount: { action: 'provide_value', field: 'amount' },
  invalid_amount: { action: 'fix_format', field: 'amount' },
  zero_amount: { action: 'fix_value', field: 'amount' },
  amount_must_be_string: { action: 'quote_amount', field: 'amount' },
  conflicting_amount: { action: 'keep_single_amount', field: 'amount' },
  missing_kind: { action: 'provide_value', field: 'kind' },
  invalid_kind: { action: 'fix_value', field: 'kind' },
  conflicting_kind: { action: 'fix_value', field: 'kind' },
  missing_description: { action: 'provide_value', field: 'description' },
  invalid_description: { action: 'fix_format', field: 'description' },
  description_too_long: { action: 'shorten_text', field: 'description' },
  invalid_external_id: { action: 'fix_format', field: 'externalId' },
  external_id_too_long: { action: 'shorten_text', field: 'externalId' },
  invalid_counterparty_name: {
    action: 'fix_format',
    field: 'counterpartyName',
  },
  counterparty_name_too_long: {
    action: 'shorten_text',
    field: 'counterpartyName',
  },
  currency_mismatch: { action: 'choose_matching_account', field: 'currency' },
  invalid_row: { action: 'fix_format', field: 'row' },
  /** A spreadsheet formula; never evaluated. The parser names the field. */
  formula_cell: { action: 'replace_formula_with_value', field: 'row' },
} as const satisfies Record<
  string,
  Readonly<{ field: string; action: string }>
>;

export type StagedRowErrorCode = keyof typeof stagedRowErrorCatalog;
export const stagedRowErrorCodes = Object.keys(
  stagedRowErrorCatalog,
) as readonly StagedRowErrorCode[];

export const stagedRowErrorFields = [
  'row',
  'date',
  'amount',
  'kind',
  'description',
  'externalId',
  'counterpartyName',
  'currency',
] as const;
export type StagedRowErrorField = (typeof stagedRowErrorFields)[number];

export const stagedRowErrorActions = [
  'provide_value',
  'fix_format',
  'fix_value',
  'quote_amount',
  'keep_single_amount',
  'shorten_text',
  'choose_matching_account',
  'replace_formula_with_value',
] as const;
export type StagedRowErrorAction = (typeof stagedRowErrorActions)[number];

/** A row error: which field, why, and what the holder can do about it. */
export type StagedRowError = Readonly<{
  field: StagedRowErrorField;
  code: StagedRowErrorCode;
  action: StagedRowErrorAction;
}>;

export function isStagedRowErrorCode(
  value: unknown,
): value is StagedRowErrorCode {
  return (
    typeof value === 'string' && Object.hasOwn(stagedRowErrorCatalog, value)
  );
}

export function isStagedRowErrorField(
  value: unknown,
): value is StagedRowErrorField {
  return stagedRowErrorFields.some((field) => field === value);
}

/**
 * Builds the full error from its code; `field` overrides the code's usual
 * field (a formula cell names the mapped field it was found in).
 */
export function stagedRowError(
  code: StagedRowErrorCode,
  field?: StagedRowErrorField,
): StagedRowError {
  const entry = stagedRowErrorCatalog[code];
  return { action: entry.action, code, field: field ?? entry.field };
}

/** A parser issue: a code, optionally on a specific field. */
export type StagedRowIssue =
  | StagedRowErrorCode
  | Readonly<{ code: StagedRowErrorCode; field: StagedRowErrorField }>;

/**
 * A row as read by a statement parser: civil date as ISO `YYYY-MM-DD`,
 * amount as a signed dot-decimal string (negative is an expense). Values the
 * parser could not normalize are passed through and rejected here. A parser
 * may report `issues` it found itself (such as a JSON number amount); the
 * fields they name are then not staged. `currency` is the currency the file
 * declares for the row, checked against the batch currency.
 */
export type RawStatementRow = Readonly<{
  rowNumber: number;
  date: string | null;
  amount: string | null;
  description: string | null;
  externalId?: string | null | undefined;
  counterpartyName?: string | null | undefined;
  currency?: string | null | undefined;
  issues?: readonly StagedRowIssue[] | undefined;
}>;

export type StagedRowSnapshot = Readonly<{
  rowNumber: number;
  occurredOn: string | null;
  kind: TransactionKind | null;
  /** Unsigned decimal in the batch currency scale; null when invalid. */
  amount: string | null;
  description: string | null;
  externalId: string | null;
  counterpartyName: string | null;
  errors: readonly StagedRowError[];
}>;

export class InvalidStagedRowError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidStagedRowError';
  }
}

const signedDecimal = /^(-?)(\d+(?:\.\d+)?)$/u;

/**
 * Validates one parsed row against the batch currency. Invalid fields are
 * kept out of the staging (null) and reported by code, so nothing raw from
 * the file is stored beyond the normalized values (RN-044).
 */
export function stageImportRow(
  raw: RawStatementRow,
  currency: Currency,
): StagedRowSnapshot {
  if (
    !Number.isSafeInteger(raw.rowNumber) ||
    raw.rowNumber < 1 ||
    raw.rowNumber > IMPORT_MAX_ROWS
  ) {
    throw new InvalidStagedRowError('Row number is out of range.');
  }
  const errors: StagedRowError[] = [];
  const report = (code: StagedRowErrorCode): void => {
    errors.push(stagedRowError(code));
  };
  const flagged = new Set<StagedRowErrorField>();
  const seen = new Set<string>();
  for (const issue of raw.issues ?? []) {
    const error =
      typeof issue === 'string'
        ? stagedRowError(issue)
        : stagedRowError(issue.code, issue.field);
    const key = `${error.code}:${error.field}`;
    if (seen.has(key)) continue;
    seen.add(key);
    errors.push(error);
    flagged.add(error.field);
  }
  if (flagged.has('row')) {
    return {
      amount: null,
      counterpartyName: null,
      description: null,
      errors,
      externalId: null,
      kind: null,
      occurredOn: null,
      rowNumber: raw.rowNumber,
    };
  }

  let occurredOn: string | null = null;
  const date = raw.date?.trim() ?? '';
  if (flagged.has('date')) {
    // Reported by the parser; nothing is staged for this field.
  } else if (date.length === 0) report('missing_date');
  else {
    try {
      occurredOn = CivilDate.parse(date).toString();
    } catch {
      report('invalid_date');
    }
  }

  let amount: string | null = null;
  let kind: TransactionKind | null = null;
  const value = raw.amount?.trim() ?? '';
  const match = value.length > 40 ? null : signedDecimal.exec(value);
  if (flagged.has('amount')) {
    // Reported by the parser; nothing is staged for this field.
  } else if (value.length === 0) report('missing_amount');
  else if (match === null) report('invalid_amount');
  else {
    try {
      const money = Money.fromDecimal(match[2] ?? '', currency);
      if (money.isZero()) report('zero_amount');
      else {
        amount = money.toDecimal();
        kind = match[1] === '-' ? 'expense' : 'income';
      }
    } catch {
      report('invalid_amount');
    }
  }
  if (flagged.has('kind')) kind = null;

  const declared = raw.currency?.trim().toUpperCase() ?? '';
  if (declared.length > 0 && declared !== currency.code) {
    report('currency_mismatch');
  }

  const description = flagged.has('description')
    ? null
    : singleLineText(raw.description);
  if (description === null && !flagged.has('description')) {
    report('missing_description');
  }
  const externalId = flagged.has('externalId')
    ? null
    : optionalText(raw.externalId);
  const counterpartyName = flagged.has('counterpartyName')
    ? null
    : singleLineText(raw.counterpartyName);
  const tooLong = (
    text: string | null,
    max: number,
    code: StagedRowErrorCode,
  ): string | null => {
    if (text === null || Array.from(text).length <= max) return text;
    report(code);
    return null;
  };

  const staged = {
    amount,
    counterpartyName: tooLong(
      counterpartyName,
      IMPORT_COUNTERPARTY_NAME_MAX_LENGTH,
      'counterparty_name_too_long',
    ),
    description: tooLong(
      description,
      IMPORT_DESCRIPTION_MAX_LENGTH,
      'description_too_long',
    ),
    externalId: tooLong(
      externalId,
      IMPORT_EXTERNAL_ID_MAX_LENGTH,
      'external_id_too_long',
    ),
    kind,
    occurredOn,
    rowNumber: raw.rowNumber,
  };
  return { ...staged, errors };
}

export function isStagedRowValid(row: StagedRowSnapshot): boolean {
  return row.errors.length === 0;
}

/** A run holding any control character or line separator. */
const controlRun = /[\s\p{Cc}]*[\p{Cc}\u2028\u2029][\s\p{Cc}]*/gu;

/**
 * Free text shown in one line: CR, LF, tab, form feed and other control
 * characters (with surrounding whitespace) collapse to one space.
 */
function singleLineText(value: string | null | undefined): string | null {
  return optionalText(value?.replace(controlRun, ' '));
}

function optionalText(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  return text.length === 0 ? null : text;
}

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

export const stagedRowErrorCodes = [
  'missing_date',
  'invalid_date',
  'missing_amount',
  'invalid_amount',
  'zero_amount',
  'missing_description',
  'description_too_long',
  'external_id_too_long',
  'counterparty_name_too_long',
] as const;
export type StagedRowErrorCode = (typeof stagedRowErrorCodes)[number];

/**
 * A row as read by a statement parser: civil date as ISO `YYYY-MM-DD`,
 * amount as a signed dot-decimal string (negative is an expense). Values the
 * parser could not normalize are passed through and rejected here.
 */
export type RawStatementRow = Readonly<{
  rowNumber: number;
  date: string | null;
  amount: string | null;
  description: string | null;
  externalId?: string | null | undefined;
  counterpartyName?: string | null | undefined;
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
  errors: readonly StagedRowErrorCode[];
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
  const errors: StagedRowErrorCode[] = [];

  let occurredOn: string | null = null;
  const date = raw.date?.trim() ?? '';
  if (date.length === 0) errors.push('missing_date');
  else {
    try {
      occurredOn = CivilDate.parse(date).toString();
    } catch {
      errors.push('invalid_date');
    }
  }

  let amount: string | null = null;
  let kind: TransactionKind | null = null;
  const value = raw.amount?.trim() ?? '';
  const match = value.length > 40 ? null : signedDecimal.exec(value);
  if (value.length === 0) errors.push('missing_amount');
  else if (match === null) errors.push('invalid_amount');
  else {
    try {
      const money = Money.fromDecimal(match[2] ?? '', currency);
      if (money.isZero()) errors.push('zero_amount');
      else {
        amount = money.toDecimal();
        kind = match[1] === '-' ? 'expense' : 'income';
      }
    } catch {
      errors.push('invalid_amount');
    }
  }

  const description = singleLineText(raw.description);
  if (description === null) errors.push('missing_description');
  const externalId = optionalText(raw.externalId);
  const counterpartyName = singleLineText(raw.counterpartyName);
  const tooLong = (
    text: string | null,
    max: number,
    code: StagedRowErrorCode,
  ): string | null => {
    if (text === null || Array.from(text).length <= max) return text;
    errors.push(code);
    return null;
  };

  return {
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
    errors,
    externalId: tooLong(
      externalId,
      IMPORT_EXTERNAL_ID_MAX_LENGTH,
      'external_id_too_long',
    ),
    kind,
    occurredOn,
    rowNumber: raw.rowNumber,
  };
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

import type {
  StatementParser,
  StatementParseResult,
} from '@seshat/application';
import type {
  ImportFormat,
  RawStatementRow,
  StagedRowErrorCode,
} from '@seshat/domain';

export const SESHAT_IMPORT_FORMAT = 'seshat-import';
export const SESHAT_IMPORT_VERSIONS = [1] as const;

const unsignedDecimal = /^\d+(?:\.\d+)?$/u;
const currencyCode = /^[A-Z]{3}$/u;

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Optional text field: absent or null is null; any other non-string is
 * reported with `code` and not staged.
 */
function textField(
  item: JsonObject,
  key: string,
  code: StagedRowErrorCode,
  issues: StagedRowErrorCode[],
): string | null {
  const value = item[key];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  issues.push(code);
  return null;
}

function readTransaction(
  item: unknown,
  rowNumber: number,
  currency: string,
): RawStatementRow {
  if (!isObject(item)) {
    return {
      amount: null,
      date: null,
      description: null,
      issues: ['invalid_row'],
      rowNumber,
    };
  }
  const issues: StagedRowErrorCode[] = [];
  const date = textField(item, 'date', 'invalid_date', issues);
  const description = textField(
    item,
    'description',
    'invalid_description',
    issues,
  );
  const externalId = textField(
    item,
    'externalId',
    'invalid_external_id',
    issues,
  );
  const counterpartyName = textField(
    item,
    'counterparty',
    'invalid_counterparty_name',
    issues,
  );

  const kind = item.kind;
  if (kind === undefined || kind === null) issues.push('missing_kind');
  else if (kind !== 'income' && kind !== 'expense') issues.push('invalid_kind');

  let amount: string | null = null;
  const value = item.amount;
  if (typeof value === 'number') issues.push('amount_must_be_string');
  else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && !unsignedDecimal.test(trimmed)) {
      // The sign comes from `kind` only; a signed amount is ambiguous.
      issues.push('invalid_amount');
    } else {
      amount =
        kind === 'expense' && trimmed.length > 0 ? `-${trimmed}` : trimmed;
    }
  } else if (value !== undefined && value !== null) {
    issues.push('invalid_amount');
  }

  return {
    amount,
    counterpartyName,
    currency,
    date,
    description,
    externalId,
    rowNumber,
    ...(issues.length === 0 ? {} : { issues }),
  };
}

/**
 * Versioned Seshat JSON (v1):
 * `{ format: "seshat-import", version: 1, currency: "BRL",
 *    transactions: [{ date, description, amount, kind, externalId?,
 *    counterparty? }] }`. Amounts are unsigned decimal strings and `kind`
 * gives the sign; a JSON number amount is a row error so precision is never
 * lost. A wrong root or unknown version fails the whole file.
 */
export class JsonStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'json';

  public parse(
    input: Readonly<{ bytes: Uint8Array; maxRows: number }>,
  ): StatementParseResult {
    let document: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        input.bytes,
      );
      document = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'unreadable_content' };
    }
    if (!isObject(document) || document.format !== SESHAT_IMPORT_FORMAT) {
      return { ok: false, reason: 'unrecognized_layout' };
    }
    if (
      !SESHAT_IMPORT_VERSIONS.some((version) => version === document.version)
    ) {
      return { ok: false, reason: 'unsupported_version' };
    }
    const { currency, transactions } = document;
    if (
      typeof currency !== 'string' ||
      !currencyCode.test(currency) ||
      !Array.isArray(transactions)
    ) {
      return { ok: false, reason: 'unrecognized_layout' };
    }
    const items: readonly unknown[] = transactions;
    if (items.length > input.maxRows) {
      return { ok: false, reason: 'too_many_rows' };
    }
    if (items.length === 0) return { ok: false, reason: 'no_rows' };
    return {
      ok: true,
      rows: items.map((item, index) =>
        readTransaction(item, index + 1, currency),
      ),
    };
  }
}

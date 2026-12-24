import type {
  StatementParseInput,
  StatementParser,
  StatementParseResult,
} from '@seshat/application';
import type { ImportFormat, RawStatementRow } from '@seshat/domain';

import {
  appliedTemplate,
  nothingToCheck,
  unusedTemplate,
  withoutDirection,
} from '../bank-templates/bank-template.js';
import {
  detectOfxTemplate,
  readOfxTemplate,
} from '../bank-templates/ofx-bank-templates.js';
import {
  child,
  childValue,
  decodeOfx,
  readOfxDocument,
  type OfxElement,
} from './ofx-document.js';

/** Message sets read, with the statement response each one holds. */
const statementSets: Readonly<Record<string, readonly string[]>> = {
  BANKMSGSRSV1: ['STMTTRNRS', 'STMTRS'],
  CREDITCARDMSGSRSV1: ['CCSTMTTRNRS', 'CCSTMTRS'],
};

/**
 * Keeps the civil date of `YYYYMMDD[HHMMSS[.XXX]][[offset:TZ]]` as written:
 * the time and zone are ignored, so the day never shifts. Anything else is
 * passed through and rejected by the domain.
 */
export function normalizeOfxDate(value: string | null): string | null {
  if (value === null) return null;
  const match = /^(\d{4})(\d{2})(\d{2})(?:\d|\.|\[|$)/u.exec(value);
  if (match === null) return value;
  const [, year = '', month = '', day = ''] = match;
  return `${year}-${month}-${day}`;
}

/**
 * Signed dot-decimal from `TRNAMT`. Accepts a leading `+`, a comma decimal
 * (some banks write `-10,50`) and a missing integer part (`-.5`). Anything
 * else is passed through and rejected by the domain.
 */
export function normalizeOfxAmount(value: string | null): string | null {
  if (value === null) return null;
  const match = /^([+-]?)(\d*)(?:[.,](\d+))?$/u.exec(value.replace(/\s/gu, ''));
  if (match === null || (match[2] === '' && match[3] === undefined)) {
    return value;
  }
  const integer = match[2] === '' ? '0' : (match[2] ?? '0');
  const fraction = match[3] === undefined ? '' : `.${match[3]}`;
  return `${match[1] === '-' ? '-' : ''}${integer}${fraction}`;
}

function text(element: OfxElement, name: string): string | null {
  const value = childValue(element, name)?.trim() ?? '';
  return value.length === 0 ? null : value;
}

/**
 * `MEMO` usually carries the detail and `NAME` (or `PAYEE/NAME`) the other
 * party: with both, MEMO is the description and NAME the counterparty; with
 * one, it is the description.
 */
function describe(
  transaction: OfxElement,
): Pick<RawStatementRow, 'description' | 'counterpartyName'> {
  const payee = child(transaction, 'PAYEE');
  const name =
    text(transaction, 'NAME') ?? (payee === null ? null : text(payee, 'NAME'));
  const memo = text(transaction, 'MEMO');
  if (memo !== null && name !== null && memo !== name) {
    return { counterpartyName: name, description: memo };
  }
  return { counterpartyName: null, description: memo ?? name };
}

/**
 * `CURRENCY/CURSYM` states that this transaction's amounts are in another
 * currency, so it overrides `CURDEF`. `ORIGCURRENCY` does not: its amounts
 * were already converted to `CURDEF` (OFX 2.1.1, 5.2).
 */
function transactionCurrency(transaction: OfxElement): string | null {
  const aggregate = child(transaction, 'CURRENCY');
  return aggregate === null ? null : text(aggregate, 'CURSYM');
}

/**
 * OFX 1.x (SGML) and 2.x (XML) statements: `STMTTRN` entries of bank and
 * credit card statements, in document order. `CURDEF` (or the
 * transaction's `CURRENCY`) is reported on each row so the domain can flag
 * a currency other than the account's.
 */
export class OfxStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'ofx';

  public parse(input: StatementParseInput): StatementParseResult {
    const document = readOfxDocument(decodeOfx(input.bytes));
    if (!document.ok) return document;
    const rows: RawStatementRow[] = [];
    let sets = 0;
    for (const set of document.root.children) {
      const path = statementSets[set.name];
      if (path === undefined) continue;
      sets += 1;
      const [wrapperName, statementName] = path;
      for (const wrapper of set.children) {
        if (wrapper.name !== wrapperName) continue;
        for (const statement of wrapper.children) {
          if (statement.name !== statementName) continue;
          const currency = text(statement, 'CURDEF');
          const list = child(statement, 'BANKTRANLIST');
          for (const transaction of list?.children ?? []) {
            if (transaction.name !== 'STMTTRN') continue;
            if (rows.length >= input.maxRows) {
              return { ok: false, reason: 'too_many_rows' };
            }
            rows.push({
              amount: normalizeOfxAmount(text(transaction, 'TRNAMT')),
              currency: transactionCurrency(transaction) ?? currency,
              date: normalizeOfxDate(text(transaction, 'DTPOSTED')),
              externalId: text(transaction, 'FITID'),
              rowNumber: rows.length + 1,
              ...describe(transaction),
            });
          }
        }
      }
    }
    if (sets === 0) return { ok: false, reason: 'unrecognized_layout' };
    if (rows.length === 0) return { ok: false, reason: 'no_rows' };
    const detection = detectOfxTemplate(document.root, rows);
    if (detection === null) return { ok: true, rows };
    if (detection.known && input.bankTemplate !== 'none') {
      return {
        // The file prints a closing balance but no opening one to add up.
        bankTemplate: appliedTemplate(detection, nothingToCheck),
        ok: true,
        rows: readOfxTemplate(detection, rows),
      };
    }
    return {
      bankTemplate: unusedTemplate(detection),
      ok: true,
      rows:
        // The file itself says it is an invoice: refusing the template does
        // not turn a payment or a credit into income (RN-083).
        !detection.known && detection.template === 'nubank-card'
          ? withoutDirection(rows)
          : readOfxTemplate(detection, rows),
    };
  }
}

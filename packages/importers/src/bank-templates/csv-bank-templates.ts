import type { RawStatementRow, StagedRowIssue } from '@seshat/domain';

import { readMoney } from '../pdf/pdf-values.js';
import { normalizeCsvDate, normalizeLabel } from '../table/column-mapping.js';
import {
  foundEvidence,
  mismatchedAt,
  nothingToCheck,
  type BalanceCheck,
  type TemplateDetection,
} from './bank-template.js';
import { cardEntryIssue, keepsCardConvention } from './nubank-card-entries.js';
import { followBalance, hundredths, isNewestFirst } from './running-balance.js';

type Records = readonly (readonly string[])[];

export type CsvTemplateReading = Readonly<{
  rows: readonly RawStatementRow[];
  check: BalanceCheck;
}>;

export interface CsvBankTemplate {
  /** Null when the file has nothing of this template. */
  detect(records: Records): TemplateDetection | null;
  /** Records before the first data row. */
  readonly headerRecords: number;
  read(records: Records): CsvTemplateReading;
}

/** `-1.234,56` or `- 1.234,56` as `-1234.56`; null for any other format. */
function brazilianAmount(cell: string | undefined): string | null {
  const text = cell?.trim() ?? '';
  const money = /,\d{2}$/u.test(text) ? readMoney(text) : null;
  if (money === null || (money.currency ?? 'BRL') !== 'BRL') return null;
  return `${money.sign === 'minus' ? '-' : ''}${money.digits}`;
}

const labels = (record: readonly string[] | undefined): string[] =>
  (record ?? []).map(normalizeLabel);
const sameLabels = (
  record: readonly string[] | undefined,
  expected: readonly string[],
): boolean => labels(record).join('\n') === expected.join('\n');

/**
 * Inter, checking account: four records about the account, the titles, then
 * one signed value and the balance after it per record.
 */
const interAccount: CsvBankTemplate = {
  detect(records) {
    const title = labels(records[0])[0] === 'extrato conta corrente';
    const fields = ['conta', 'periodo', 'saldo'].filter(
      (field, index) => labels(records[index + 1])[0] === field,
    ).length;
    const titles = sameLabels(records[4], [
      'data lancamento',
      'historico',
      'descricao',
      'valor',
      'saldo',
    ]);
    if (!title || (fields === 0 && !titles)) return null;
    return {
      // The file never names the bank.
      confidence: 'medium',
      evidence: foundEvidence({
        column_titles: titles,
        document_title: title,
        header_fields: fields === 3,
      }),
      known: fields === 3 && titles,
      template: 'inter-account',
      version: 1,
    };
  },
  headerRecords: 5,
  read(records) {
    const entries = records.slice(this.headerRecords).map((record) => {
      const [date, history, description, value, balance] = record;
      return {
        amount: brazilianAmount(value),
        balance: brazilianAmount(balance),
        complete: record.length === 5,
        date: normalizeCsvDate(date),
        description: [history, description]
          .map((text) => text?.trim() ?? '')
          .filter((text) => text.length > 0)
          .join(' - '),
      };
    });
    const balanced = entries.map(({ amount, balance, complete }) => ({
      amount: amount === null || !complete ? null : hundredths(amount),
      balance: balance === null || !complete ? null : hundredths(balance),
    }));
    const newestFirst = isNewestFirst(
      balanced,
      entries.map(({ date }) => date),
      null,
    );
    const steps = followBalance(balanced, null, newestFirst);
    const wrong = steps.flatMap((step, index) =>
      step === 'sign' || step === 'broken' ? [index + 1] : [],
    );
    const closing = brazilianAmount(records[3]?.[1]);
    const latest = balanced.at(newestFirst ? 0 : -1)?.balance ?? null;
    const closes =
      closing === null || latest === null
        ? null
        : hundredths(closing) === latest;
    if (closes === false) wrong.push(newestFirst ? 1 : balanced.length);
    return {
      check:
        wrong.length > 0
          ? mismatchedAt(wrong)
          : closes === true || steps.includes('matched')
            ? { result: 'matched', rows: [] }
            : nothingToCheck,
      rows: entries.map((entry, index): RawStatementRow => {
        const issues: StagedRowIssue[] = [];
        if (!entry.complete) issues.push('invalid_row');
        else if (entry.amount === null) issues.push('invalid_amount');
        else if (steps[index] === 'sign') issues.push('ambiguous_sign');
        return {
          amount: entry.amount,
          currency: 'BRL',
          date: entry.date,
          description: entry.description,
          rowNumber: index + 1,
          ...(issues.length === 0 ? {} : { issues }),
        };
      }),
    };
  },
};

/**
 * Nubank, card invoice: charges are positive and credits negative, the
 * opposite of an account. The file says neither the bank nor the product.
 */
const nubankCard: CsvBankTemplate = {
  detect(records) {
    const header = labels(records[0]);
    const named = ['date', 'title', 'amount'].every((label) =>
      header.includes(label),
    );
    if (!named) return null;
    const titles = sameLabels(records[0], ['date', 'title', 'amount']);
    const data = records.slice(this.headerRecords);
    const amounts = data.flatMap(([, title = '', amount]) => {
      const value = brazilianAmount(amount);
      return value === null ? [] : [{ isCredit: value.startsWith('-'), title }];
    });
    const format =
      /^\d{4}-\d{2}-\d{2}$/u.test(data[0]?.[0] ?? '') &&
      brazilianAmount(data[0]?.[2]) !== null &&
      keepsCardConvention(amounts);
    return {
      confidence: 'medium',
      evidence: foundEvidence({ column_titles: true, value_format: format }),
      known: titles && (format || data.length === 0),
      template: 'nubank-card',
      version: 1,
    };
  },
  headerRecords: 1,
  read(records) {
    return {
      // The file prints neither a balance nor the invoice total.
      check: nothingToCheck,
      rows: records
        .slice(this.headerRecords)
        .map((record, index): RawStatementRow => {
          const [date, title, cell] = record;
          const value = brazilianAmount(cell);
          const isCredit = value?.startsWith('-') === true;
          const issue =
            record.length !== 3
              ? 'invalid_row'
              : value === null
                ? 'invalid_amount'
                : cardEntryIssue(title ?? null, isCredit);
          return {
            amount:
              value === null ? null : isCredit ? value.slice(1) : `-${value}`,
            currency: 'BRL',
            date: date ?? null,
            description: title ?? null,
            rowNumber: index + 1,
            ...(issue === null ? {} : { issues: [issue] }),
          };
        }),
    };
  },
};

export const csvBankTemplates: readonly CsvBankTemplate[] = [
  interAccount,
  nubankCard,
];

export function detectCsvTemplate(records: Records): Readonly<{
  template: CsvBankTemplate;
  detection: TemplateDetection;
}> | null {
  for (const template of csvBankTemplates) {
    const detection = template.detect(records);
    if (detection !== null) return { detection, template };
  }
  return null;
}

import { Money, type CurrencySnapshot, type ImportBatch } from '@seshat/domain';

import type { ImportStagingCounts } from './import-ports.js';

/**
 * Predicted effect of confirming a batch on one account (US-074): sums of
 * the included valid rows as decimal strings in the account currency.
 */
export type ImportBatchEffect = Readonly<{
  accountId: string;
  currency: CurrencySnapshot;
  income: string;
  expense: string;
  /** income − expense; may be negative. */
  net: string;
}>;

/** What the review screen shows about a batch before confirmation. */
export type ImportBatchSummary = Readonly<{
  rows: number;
  /** Included rows without errors: what a confirmation records. */
  valid: number;
  /** Included rows with errors: a confirmation is refused while > 0. */
  invalid: number;
  excluded: number;
  /** One entry per target account and currency (one per batch today). */
  effects: readonly ImportBatchEffect[];
  /**
   * Duplicate suspicions among included rows (US-075): exact and suspected
   * counts, those still undecided (confirmation is refused while > 0) and
   * those the holder kept as the existing entry (not recorded, not in the
   * effects).
   */
  duplicates: Readonly<{
    exact: number;
    suspected: number;
    undecided: number;
    keptExisting: number;
  }>;
}>;

export function summarizeImportBatch(
  batch: ImportBatch,
  counts: ImportStagingCounts,
): ImportBatchSummary {
  const currency = batch.currency;
  const income = Money.fromMinorUnits(counts.incomeMinorUnits, currency);
  const expense = Money.fromMinorUnits(counts.expenseMinorUnits, currency);
  return {
    effects: [
      {
        accountId: batch.toSnapshot().accountId,
        currency: currency.toSnapshot(),
        expense: expense.toDecimal(),
        income: income.toDecimal(),
        net: income.subtract(expense).toDecimal(),
      },
    ],
    duplicates: {
      exact: counts.exactDuplicates,
      keptExisting: counts.keptExisting,
      suspected: counts.suspectedDuplicates,
      undecided: counts.undecidedDuplicates,
    },
    excluded: counts.excluded,
    invalid: counts.invalid,
    rows: counts.rows,
    valid: counts.valid,
  };
}

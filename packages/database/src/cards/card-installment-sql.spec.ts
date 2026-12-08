import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import {
  changeNotReversed,
  installmentNotRemoved,
} from './card-installment-sql.js';

const REMOVAL = /c\."kind" IN \('prepayment', 'renegotiation'\)/u;

async function source(relative: string): Promise<string> {
  return readFile(new URL(relative, import.meta.url), 'utf8');
}

/**
 * ADR-042 / ADR-049: the rule "installment not removed" is written once and
 * shared by the invoice composition, the purchase filters and the journal.
 */
describe('card installment SQL', () => {
  it('binds the removal rule to the given alias', () => {
    const sql = installmentNotRemoved('i').sql;
    expect(sql).toMatch(REMOVAL);
    expect(sql).toContain('c."plan_id" = "i"."plan_id"');
    expect(sql).toContain(
      'c."effective_cycle_closes_on" < "i"."cycle_closes_on"',
    );
    expect(sql).toContain(changeNotReversed('c').sql);
  });

  it('refuses an alias that is not a plain identifier', () => {
    expect(() => installmentNotRemoved('i"; DROP')).toThrow(/alias/u);
  });

  it('keeps a single copy of the rule in the card module and the journal', async () => {
    for (const file of [
      './card-cycle-charges.ts',
      './prisma-card-purchase-repository.ts',
      '../transactions/prisma-transaction-journal-reader.ts',
      '../transactions/transaction-journal-sql.ts',
    ]) {
      const text = await source(file);
      expect(text, file).not.toMatch(/'prepayment', 'renegotiation'/u);
    }
    expect(await source('./card-cycle-charges.ts')).toContain(
      "installmentNotRemoved('i')",
    );
    // The journal selection, shared with the wealth series (ADR-050).
    expect(
      await source('../transactions/transaction-journal-sql.ts'),
    ).toContain("installmentNotRemoved('i')");
  });
});

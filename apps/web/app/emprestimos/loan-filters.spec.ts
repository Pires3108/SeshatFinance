import { describe, expect, it } from 'vitest';

import {
  emptyLoanFilters,
  isLoanTotals,
  loanFilterError,
  loanFilterQuery,
} from './loan-filter-query';

describe('loan filters', () => {
  it('sends an exclusive contract end and only the chosen filters', () => {
    expect(loanFilterQuery(emptyLoanFilters)).toBe('');
    expect(
      loanFilterQuery({
        ...emptyLoanFilters,
        status: 'active',
        direction: 'payable',
        contractedFrom: '2026-01-01',
        contractedThrough: '2026-12-31',
        paymentDeclared: 'false',
      }),
    ).toBe(
      'status=active&direction=payable&contractedFrom=2026-01-01&contractedTo=2027-01-01&paymentDeclared=false',
    );
  });

  it('refuses an inverted or impossible contract period', () => {
    expect(
      loanFilterError({
        ...emptyLoanFilters,
        contractedFrom: '2026-02-01',
        contractedThrough: '2026-01-31',
      }),
    ).toBe('A data final não pode ser anterior à inicial.');
    expect(
      loanFilterError({ ...emptyLoanFilters, contractedFrom: '2026-02-30' }),
    ).not.toBeNull();
  });

  it('accepts signed decimal totals per currency only', () => {
    const total = {
      count: 2,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      paidTotal: '10.00',
      pending: '-5.00',
      principal: '100.00',
      total: '110.00',
    };
    expect(isLoanTotals([total])).toBe(true);
    expect(isLoanTotals([{ ...total, pending: 5 }])).toBe(false);
  });
});

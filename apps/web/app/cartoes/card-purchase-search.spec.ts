import { describe, expect, it } from 'vitest';

import {
  emptyPurchaseFilters,
  isPurchaseTotals,
  purchaseFilterError,
  purchaseFilterQuery,
} from './purchase-filters';

describe('card purchase filters', () => {
  it('sends an exclusive cycle end and only the chosen filters', () => {
    expect(purchaseFilterQuery(emptyPurchaseFilters)).toBe('');
    expect(
      purchaseFilterQuery({
        ...emptyPurchaseFilters,
        cycleFrom: '2026-01-10',
        cycleThrough: '2026-06-10',
        installment: 'true',
        invoiceStatus: 'closed',
        settlementDeclared: 'false',
      }),
    ).toBe(
      'cycleFrom=2026-01-10&cycleTo=2026-06-11&installment=true&invoiceStatus=closed&settlementDeclared=false',
    );
  });

  it('refuses an inverted cycle range', () => {
    expect(
      purchaseFilterError({
        ...emptyPurchaseFilters,
        cycleFrom: '2026-06-10',
        cycleThrough: '2026-01-10',
      }),
    ).toBe('A data final não pode ser anterior à inicial.');
    expect(purchaseFilterError(emptyPurchaseFilters)).toBeNull();
  });

  it('accepts card totals with decimal strings only', () => {
    const total = {
      amount: '89.90',
      count: 1,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
    };
    expect(isPurchaseTotals([total])).toBe(true);
    expect(isPurchaseTotals([{ ...total, amount: 89.9 }])).toBe(false);
  });
});

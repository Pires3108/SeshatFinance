import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import { calculateAccountAvailability } from '../reserves/account-reserve.js';
import { calculateWealthOverview } from './wealth-overview.js';

const asOf = new Date('2026-12-01T12:00:00Z');
const brl = (amount: string): Money =>
  Money.fromDecimal(amount, Currency.create('BRL', 2));
const usd = (amount: string): Money =>
  Money.fromDecimal(amount, Currency.create('USD', 2));

describe('wealth overview (US-066)', () => {
  it('counts the reserve once and deducts only outstanding debt from net worth', () => {
    const input = {
      accounts: [calculateAccountAvailability(brl('100'), brl('30'))],
      asOf,
      debts: [brl('20')],
      investments: [],
      quotes: [],
      receivables: [],
    };
    const { metrics } = calculateWealthOverview(input);
    expect(metrics.available.amount?.toDecimal()).toBe('70.00');
    expect(metrics.saved.amount?.toDecimal()).toBe('30.00');
    expect(metrics.invested.amount?.toDecimal()).toBe('0.00');
    expect(metrics.debts.amount?.toDecimal()).toBe('20.00');
    expect(metrics.netWorth.amount?.toDecimal()).toBe('80.00');

    const paid = calculateWealthOverview({
      ...input,
      accounts: [calculateAccountAvailability(brl('80'), brl('30'))],
      debts: [],
    });
    expect(paid.metrics.netWorth.amount?.toDecimal()).toBe('80.00');
  });

  it('preserves net worth across an internal investment contribution and distinguishes the valuation', () => {
    const input = {
      accounts: [calculateAccountAvailability(brl('80'), null)],
      asOf,
      debts: [],
      investments: [{ amount: brl('20'), valuationMissing: true }],
      quotes: [],
      receivables: [],
    };
    const { metrics } = calculateWealthOverview(input);
    expect(metrics.netWorth.amount?.toDecimal()).toBe('100.00');
    expect(metrics.invested).toMatchObject({
      coverage: 'partial',
      missingValuationCount: 1,
    });
    const reported = calculateWealthOverview({
      ...input,
      investments: [{ amount: brl('25'), valuationMissing: false }],
    });
    expect(reported.metrics.invested.amount?.toDecimal()).toBe('25.00');
    expect(reported.metrics.netWorth.amount?.toDecimal()).toBe('105.00');
  });

  it('rounds once per currency and preserves the applicable quote provenance', () => {
    const quote = {
      effectiveAt: asOf,
      id: 'applicable',
      rate: '0.5',
      source: 'Manual',
      sourceCurrencyCode: 'USD',
      targetCurrencyCode: 'BRL',
    };
    const accounts = [
      calculateAccountAvailability(usd('0.01'), null),
      calculateAccountAvailability(usd('0.01'), null),
    ];
    const input = {
      accounts,
      asOf,
      debts: [],
      investments: [],
      quotes: [],
      receivables: [],
    };
    const unavailable = calculateWealthOverview(input);
    expect(unavailable.metrics.available).toMatchObject({
      amount: null,
      coverage: 'unavailable',
      missingQuoteCount: 2,
    });
    const partial = calculateWealthOverview({
      ...input,
      accounts: [...accounts, calculateAccountAvailability(brl('5'), null)],
    });
    expect(partial.metrics.available.amount?.toDecimal()).toBe('5.00');
    expect(partial.metrics.available.coverage).toBe('partial');

    const converted = calculateWealthOverview({
      ...input,
      quotes: [
        quote,
        { ...quote, effectiveAt: new Date('2026-12-02T12:00:00Z'), rate: '9' },
      ],
    });
    expect(converted.metrics.available.amount?.toDecimal()).toBe('0.01');
    expect(converted.metrics.available.quotes).toEqual([
      { ...quote, inverted: false },
    ]);
    expect(accounts[0]?.book.toDecimal()).toBe('0.01');
  });
});

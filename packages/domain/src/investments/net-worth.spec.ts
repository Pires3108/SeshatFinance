import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import type { PresentationQuote } from '../money/presentation-conversion.js';
import { consolidateNetWorth, convertedAmount } from './net-worth.js';

const brl = Currency.create('BRL', 2);
const usd = Currency.create('USD', 2);
const eur = Currency.create('EUR', 2);
const at = new Date('2026-11-30T12:00:00.000Z');
const usdQuote: PresentationQuote = {
  effectiveAt: new Date('2026-11-29T12:00:00.000Z'),
  id: 'quote-usd',
  rate: '5.4321',
  source: 'Banco Central',
  sourceCurrencyCode: 'USD',
  targetCurrencyCode: 'BRL',
};

describe('consolidateNetWorth (US-057, RF-055, INV-049)', () => {
  it('adds book balances and invested values once, in BRL', () => {
    const worth = consolidateNetWorth({
      accounts: [{ balance: Money.fromDecimal('3500.00', brl), id: 'a1' }],
      at,
      investments: [
        { effectiveValue: Money.fromDecimal('1500.00', brl), id: 'i1' },
      ],
      quotes: [],
    });
    expect(worth.accountsTotal.toDecimal()).toBe('3500.00');
    expect(worth.investedTotal.toDecimal()).toBe('1500.00');
    expect(worth.total.toDecimal()).toBe('5000.00');
    expect(worth.unconvertedCount).toBe(0);
  });

  it('converts with the quote in force and keeps the original amount', () => {
    const worth = consolidateNetWorth({
      accounts: [],
      at,
      investments: [
        { effectiveValue: Money.fromDecimal('100.00', usd), id: 'i1' },
      ],
      quotes: [
        usdQuote,
        {
          ...usdQuote,
          effectiveAt: new Date('2026-12-01T00:00:00Z'),
          id: 'future',
          rate: '9',
        },
      ],
    });
    const [line] = worth.investments;
    expect(line?.original.toDecimal()).toBe('100.00');
    expect(line?.conversion).toMatchObject({
      quoteId: 'quote-usd',
      rate: '5.4321',
      status: 'available',
    });
    // 100 × 5.4321 = 543.21.
    expect(worth.investedTotal.toDecimal()).toBe('543.21');
  });

  it('leaves items without a quote apart instead of counting zero', () => {
    const worth = consolidateNetWorth({
      accounts: [
        { balance: Money.fromDecimal('200.00', eur), id: 'a-eur' },
        { balance: Money.fromDecimal('10.00', brl), id: 'a-brl' },
      ],
      at,
      investments: [],
      quotes: [usdQuote],
    });
    expect(worth.unconvertedCount).toBe(1);
    expect(worth.accountsTotal.toDecimal()).toBe('10.00');
    const euro = worth.accounts.find((line) => line.id === 'a-eur');
    expect(euro === undefined ? undefined : convertedAmount(euro)).toBeNull();
  });

  it('keeps an aporte with account neutral for the total (INV-027)', () => {
    const before = consolidateNetWorth({
      accounts: [{ balance: Money.fromDecimal('5000.00', brl), id: 'a1' }],
      at,
      investments: [
        { effectiveValue: Money.fromDecimal('0.00', brl), id: 'i1' },
      ],
      quotes: [],
    });
    const after = consolidateNetWorth({
      accounts: [{ balance: Money.fromDecimal('3500.00', brl), id: 'a1' }],
      at,
      investments: [
        { effectiveValue: Money.fromDecimal('1500.00', brl), id: 'i1' },
      ],
      quotes: [],
    });
    expect(after.total.equals(before.total)).toBe(true);
  });
});

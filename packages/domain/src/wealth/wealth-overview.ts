import { NET_WORTH_CURRENCY } from '../investments/net-worth.js';
import { Money } from '../money/money.js';
import {
  convertForPresentation,
  type PresentationConversion,
  type PresentationQuote,
} from '../money/presentation-conversion.js';
import type { AccountAvailability } from '../reserves/account-reserve.js';

export const wealthMetricNames = [
  'available',
  'saved',
  'invested',
  'debts',
  'netWorth',
] as const;

export type WealthMetric = Readonly<{
  amount: Money | null;
  coverage: 'complete' | 'partial' | 'unavailable';
  missingQuoteCount: number;
  missingValuationCount: number;
  nativeTotals: readonly Readonly<{
    amount: Money;
    conversion: PresentationConversion;
  }>[];
  quotes: readonly (PresentationQuote & Readonly<{ inverted: boolean }>)[];
}>;

export type WealthOverview = Readonly<{
  asOf: Date;
  empty: boolean;
  metrics: Readonly<Record<(typeof wealthMetricNames)[number], WealthMetric>>;
}>;

type Component = Readonly<{
  amount: Money;
  valuationMissing?: boolean;
  subtract?: boolean;
}>;

export function calculateWealthOverview(
  input: Readonly<{
    accounts: readonly AccountAvailability[];
    asOf: Date;
    debts: readonly Money[];
    investments: readonly Readonly<{
      amount: Money;
      valuationMissing: boolean;
    }>[];
    quotes: readonly PresentationQuote[];
    receivables: readonly Money[];
  }>,
): WealthOverview {
  const { accounts, asOf, investments, quotes } = input;
  const saved = accounts.flatMap(({ reserved }) =>
    reserved.isZero() ? [] : [{ amount: reserved }],
  );
  const debts = input.debts.map((amount) => ({ amount }));
  const receivables = input.receivables.map((amount) => ({ amount }));
  const summarize = (components: readonly Component[]): WealthMetric =>
    summarizeMetric(components, quotes, asOf);
  return {
    asOf,
    empty:
      accounts.length +
        investments.length +
        debts.length +
        receivables.length ===
      0,
    metrics: {
      available: summarize(
        accounts.map(({ available }) => ({ amount: available })),
      ),
      saved: summarize(saved),
      invested: summarize(investments),
      debts: summarize(debts),
      netWorth: summarize([
        ...accounts.map(({ book }) => ({ amount: book })),
        ...investments,
        ...receivables,
        ...debts.map(({ amount }) => ({ amount, subtract: true })),
      ]),
    },
  };
}

function summarizeMetric(
  components: readonly Component[],
  quotes: readonly PresentationQuote[],
  asOf: Date,
): WealthMetric {
  let total = Money.fromMinorUnits(0n, NET_WORTH_CURRENCY);
  let counted = 0;
  let missingQuoteCount = 0;
  let missingValuationCount = 0;
  const usedQuotes = new Map<
    string,
    PresentationQuote & Readonly<{ inverted: boolean }>
  >();
  const native = new Map<string, { total: Money; count: number }>();
  for (const { amount, subtract, valuationMissing } of components) {
    if (valuationMissing === true) {
      missingValuationCount += 1;
      // An absent valuation with no known flow cannot establish a zero value.
      if (amount.isZero()) continue;
    }
    const key = `${amount.currency.code}:${String(amount.currency.minorUnitScale)}`;
    const entry = native.get(key);
    const signed = subtract === true ? amount.negate() : amount;
    native.set(key, {
      count: (entry?.count ?? 0) + 1,
      total: entry === undefined ? signed : entry.total.add(signed),
    });
  }
  const nativeTotals: WealthMetric['nativeTotals'][number][] = [];
  for (const { total: amount, count } of native.values()) {
    const conversion = convertForPresentation(
      amount,
      NET_WORTH_CURRENCY,
      quotes,
      asOf,
    );
    nativeTotals.push({ amount, conversion });
    if (conversion.status === 'unavailable') {
      missingQuoteCount += count;
      continue;
    }
    const converted =
      conversion.status === 'same-currency' ? amount : conversion.amount;
    if (conversion.status === 'available') {
      const original = amount.currency.code;
      const target = NET_WORTH_CURRENCY.code;
      usedQuotes.set(conversion.quoteId, {
        id: conversion.quoteId,
        effectiveAt: conversion.effectiveAt,
        rate: conversion.rate,
        source: conversion.source,
        inverted: conversion.inverted,
        sourceCurrencyCode: conversion.inverted ? target : original,
        targetCurrencyCode: conversion.inverted ? original : target,
      });
    }
    total = total.add(converted);
    counted += count;
  }
  const incomplete = missingQuoteCount + missingValuationCount > 0;
  const coverage = incomplete
    ? counted === 0
      ? 'unavailable'
      : 'partial'
    : 'complete';
  return {
    amount: coverage === 'unavailable' ? null : total,
    coverage,
    missingQuoteCount,
    missingValuationCount,
    nativeTotals,
    quotes: [...usedQuotes.values()],
  };
}

import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  convertForPresentation,
  type PresentationConversion,
  type PresentationQuote,
} from '../money/presentation-conversion.js';

export type NetWorthItem = Readonly<{
  id: string;
  /** The stored amount in its own currency; never changed (RN-075). */
  original: Money;
  conversion: PresentationConversion;
}>;

/**
 * Net worth in BRL (US-057, RF-055, ADR-044): the book balance of every
 * counted account plus the effective value of every counted investment, each
 * counted once. Items without a quote stay apart and add nothing (INV-049).
 */
export type NetWorth = Readonly<{
  currency: Currency;
  accountsTotal: Money;
  investedTotal: Money;
  total: Money;
  accounts: readonly NetWorthItem[];
  investments: readonly NetWorthItem[];
  /** Accounts and investments left out of the totals for lack of a quote. */
  unconvertedCount: number;
}>;

export const NET_WORTH_CURRENCY = Currency.create('BRL', 2);

export function consolidateNetWorth(
  input: Readonly<{
    accounts: readonly Readonly<{ id: string; balance: Money }>[];
    investments: readonly Readonly<{ id: string; effectiveValue: Money }>[];
    quotes: readonly PresentationQuote[];
    at: Date;
  }>,
): NetWorth {
  const currency = NET_WORTH_CURRENCY;
  const item = (id: string, original: Money): NetWorthItem => ({
    conversion: convertForPresentation(
      original,
      currency,
      input.quotes,
      input.at,
    ),
    id,
    original,
  });
  const accounts = input.accounts.map(({ balance, id }) => item(id, balance));
  const investments = input.investments.map(({ effectiveValue, id }) =>
    item(id, effectiveValue),
  );
  const accountsTotal = sum(accounts, currency);
  const investedTotal = sum(investments, currency);
  return {
    accounts,
    accountsTotal,
    currency,
    investedTotal,
    investments,
    total: accountsTotal.add(investedTotal),
    unconvertedCount: [...accounts, ...investments].filter(
      (line) => line.conversion.status === 'unavailable',
    ).length,
  };
}

/** The amount an item adds to the BRL total, or null without a quote. */
export function convertedAmount(item: NetWorthItem): Money | null {
  switch (item.conversion.status) {
    case 'same-currency':
      return item.original;
    case 'available':
      return item.conversion.amount;
    default:
      return null;
  }
}

function sum(items: readonly NetWorthItem[], currency: Currency): Money {
  return items.reduce(
    (total, line) =>
      total.add(convertedAmount(line) ?? Money.fromMinorUnits(0n, currency)),
    Money.fromMinorUnits(0n, currency),
  );
}

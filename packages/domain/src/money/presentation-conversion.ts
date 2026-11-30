import type { Currency } from './currency.js';
import { Money } from './money.js';

/** A manual quote: one unit of `source` is worth `rate` units of `target`. */
export type PresentationQuote = Readonly<{
  id: string;
  sourceCurrencyCode: string;
  targetCurrencyCode: string;
  rate: string;
  source: string;
  effectiveAt: Date;
}>;

/**
 * A presentation-only conversion (US-022, ADR-044). It keeps the quote that
 * produced it and never changes the stored amount.
 */
export type PresentationConversion =
  | Readonly<{ status: 'same-currency' }>
  | Readonly<{
      status: 'available';
      amount: Money;
      quoteId: string;
      rate: string;
      inverted: boolean;
      source: string;
      effectiveAt: Date;
    }>
  | Readonly<{ status: 'unavailable'; reason: 'missing-quote' }>;

export class InvalidPresentationQuoteError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidPresentationQuoteError';
  }
}

/**
 * Converts `amount` into `currency` with the newest quote effective at
 * `now`, direct or inverse, rounding once HALF_UP (ADR-042). Without a
 * quote the result is `unavailable`, never zero (INV-049).
 */
export function convertForPresentation(
  amount: Money,
  currency: Currency,
  quotes: readonly PresentationQuote[],
  now: Date,
): PresentationConversion {
  if (amount.currency.equals(currency)) return { status: 'same-currency' };
  const from = amount.currency.code;
  const to = currency.code;
  let chosen: Readonly<{ quote: PresentationQuote; inverted: boolean }> | null =
    null;
  for (const quote of quotes) {
    if (quote.effectiveAt.getTime() > now.getTime()) continue;
    const direct =
      quote.sourceCurrencyCode === from && quote.targetCurrencyCode === to;
    const inverse =
      quote.sourceCurrencyCode === to && quote.targetCurrencyCode === from;
    if (!direct && !inverse) continue;
    const newer =
      chosen === null ||
      quote.effectiveAt.getTime() > chosen.quote.effectiveAt.getTime() ||
      (quote.effectiveAt.getTime() === chosen.quote.effectiveAt.getTime() &&
        direct &&
        chosen.inverted);
    if (newer) chosen = { inverted: inverse, quote };
  }
  if (chosen === null)
    return { reason: 'missing-quote', status: 'unavailable' };

  const rate = parseRate(chosen.quote.rate);
  const [numerator, denominator] = chosen.inverted
    ? [rate.denominator, rate.numerator]
    : [rate.numerator, rate.denominator];
  const scaleUp = 10n ** BigInt(currency.minorUnitScale);
  const scaleDown = 10n ** BigInt(amount.currency.minorUnitScale);
  const minor = divideHalfUp(
    amount.toMinorUnits() * numerator * scaleUp,
    denominator * scaleDown,
  );
  return {
    amount: Money.fromMinorUnits(minor, currency),
    effectiveAt: new Date(chosen.quote.effectiveAt.getTime()),
    inverted: chosen.inverted,
    quoteId: chosen.quote.id,
    rate: chosen.quote.rate,
    source: chosen.quote.source,
    status: 'available',
  };
}

function parseRate(
  rate: string,
): Readonly<{ numerator: bigint; denominator: bigint }> {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(rate);
  if (match === null) {
    throw new InvalidPresentationQuoteError(
      'Quote rate must be a plain decimal.',
    );
  }
  const fraction = match[2] ?? '';
  const numerator = BigInt(`${match[1] ?? '0'}${fraction}`);
  if (numerator === 0n) {
    throw new InvalidPresentationQuoteError('Quote rate must be positive.');
  }
  return { denominator: 10n ** BigInt(fraction.length), numerator };
}

/** Integer division rounding half away from zero (HALF_UP, ADR-042). */
function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = (n * 2n + d) / (2n * d);
  return negative ? -quotient : quotient;
}

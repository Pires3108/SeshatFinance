import type { CivilDate } from '../calendar/civil-date.js';
import { Rational } from '../interest/rational.js';
import { CurrencyMismatchError, Money } from '../money/money.js';
import type { InvestmentCurrentValue } from './investment-current-value.js';
import {
  isInvestmentIncomeKind,
  type InvestmentEvent,
  type InvestmentEventSnapshot,
} from './investment-event.js';
import type { Investment } from './investment.js';

/** Places of the return percentage (ADR-044). */
export const RETURN_PERCENT_SCALE = 4;

export type InvestmentValueSource = 'reported' | 'flows-only';

/**
 * Derived position of one investment (US-056, RF-054, INV-028). Cost, current
 * value and income are always separate amounts; nothing here is stored.
 */
export type InvestmentPosition = Readonly<{
  /** Quantity in custody; null for types tracked only by value. */
  quantity: string | null;
  /** Weighted average cost, rounded once at the end (HALF_UP). */
  cost: Money;
  contributions: Money;
  redemptions: Money;
  /** Rendimentos, dividendos e juros, with or without an account. */
  incomeReceived: Money;
  /** The part of the income that entered an account. */
  incomePaidOut: Money;
  /** The part of the income kept inside the investment. */
  incomeReinvested: Money;
  fees: Money;
  taxes: Money;
  /** Reported value plus the flows after its reference date (RN-074). */
  effectiveValue: Money;
  valueSource: InvestmentValueSource;
  nominalResult: Money;
  /** Nominal result over contributions, in percent; null without aportes. */
  returnPercent: string | null;
  daysInvested: number;
}>;

/**
 * Computes the position from the active events, the declared current value
 * and today in the holder's time zone. Every intermediate amount is an exact
 * rational; only the final figures are rounded to the currency scale.
 */
export function calculateInvestmentPosition(
  input: Readonly<{
    investment: Investment;
    events: readonly InvestmentEvent[];
    currentValue: InvestmentCurrentValue | null;
    today: CivilDate;
  }>,
): InvestmentPosition {
  const currency = input.investment.currency;
  const scale = input.investment.quantityScale;
  const events = input.events
    .map((event) => event.toSnapshot())
    .filter(
      (event) =>
        event.lifecycle === 'active' &&
        event.investmentId === input.investment.id,
    )
    .sort(chronological);
  for (const event of events) {
    const eventCurrency = Money.restore(event.amount).currency;
    if (!eventCurrency.equals(currency)) {
      throw new CurrencyMismatchError(currency, eventCurrency);
    }
  }
  const value =
    input.currentValue?.amount.currency.equals(currency) === true
      ? input.currentValue
      : null;
  const cutoff = value?.referenceDate.toString() ?? null;

  let held = Rational.zero;
  let cost = Rational.zero;
  let contributions = 0n;
  let redemptions = 0n;
  let incomePaidOut = 0n;
  let incomeReinvested = 0n;
  let fees = 0n;
  let taxes = 0n;
  let flowsAfterReport = 0n;

  for (const event of events) {
    const amount = Money.restore(event.amount).toMinorUnits();
    const after = cutoff === null || event.occurredOn > cutoff;
    switch (event.kind) {
      case 'contribution': {
        contributions += amount;
        cost = cost.add(Rational.of(amount));
        if (scale !== null && event.quantity !== null) {
          held = held.add(Rational.fromDecimal(event.quantity));
        }
        if (after) flowsAfterReport += amount;
        break;
      }
      case 'redemption': {
        redemptions += amount;
        if (scale !== null && event.quantity !== null) {
          const sold = Rational.fromDecimal(event.quantity);
          cost =
            held.compare(sold) <= 0
              ? Rational.zero
              : cost.multiply(held.subtract(sold).divide(held));
          held = held.compare(sold) <= 0 ? Rational.zero : held.subtract(sold);
        } else {
          const left = cost.subtract(Rational.of(amount));
          cost = left.compare(Rational.zero) < 0 ? Rational.zero : left;
        }
        if (after) flowsAfterReport -= amount;
        break;
      }
      case 'fee':
        fees += amount;
        break;
      case 'tax':
        taxes += amount;
        break;
      default:
        if (isInvestmentIncomeKind(event.kind)) {
          if (event.accountId === null) {
            incomeReinvested += amount;
            if (after) flowsAfterReport += amount;
          } else {
            incomePaidOut += amount;
          }
        }
    }
  }

  const base = value?.amount.toMinorUnits() ?? 0n;
  const effective = base + flowsAfterReport;
  const nominal =
    effective + redemptions + incomePaidOut - contributions - fees - taxes;
  const money = (minor: bigint): Money => Money.fromMinorUnits(minor, currency);

  return {
    contributions: money(contributions),
    cost: money(cost.roundHalfUp()),
    daysInvested: Math.max(
      0,
      daysBetween(input.investment.startDate, input.today),
    ),
    effectiveValue: money(effective),
    fees: money(fees),
    incomePaidOut: money(incomePaidOut),
    incomeReceived: money(incomePaidOut + incomeReinvested),
    incomeReinvested: money(incomeReinvested),
    nominalResult: money(nominal),
    quantity: scale === null ? null : formatDecimal(held, scale, false),
    redemptions: money(redemptions),
    returnPercent:
      contributions === 0n
        ? null
        : formatDecimal(
            Rational.of(nominal * 100n, contributions),
            RETURN_PERCENT_SCALE,
            true,
          ),
    taxes: money(taxes),
    valueSource: value === null ? 'flows-only' : 'reported',
  };
}

/** Same order the custody check uses: date, aportes first, then creation. */
function chronological(
  left: InvestmentEventSnapshot,
  right: InvestmentEventSnapshot,
): number {
  if (left.occurredOn !== right.occurredOn) {
    return left.occurredOn < right.occurredOn ? -1 : 1;
  }
  const leftRank = left.kind === 'contribution' ? 0 : 1;
  const rightRank = right.kind === 'contribution' ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  const created = left.createdAt.getTime() - right.createdAt.getTime();
  if (created !== 0) return created;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function daysBetween(from: CivilDate, to: CivilDate): number {
  const start = Date.UTC(from.year, from.month - 1, from.day);
  const end = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((end - start) / 86_400_000);
}

/**
 * Plain decimal with `scale` places, HALF_UP. With `fixed` the trailing
 * zeros are kept (percentages); otherwise they are removed (quantities).
 */
function formatDecimal(value: Rational, scale: number, fixed: boolean): string {
  const scaled = value
    .multiply(Rational.of(10n ** BigInt(scale)))
    .roundHalfUp();
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled)
    .toString()
    .padStart(scale + 1, '0');
  const integer = scale === 0 ? digits : digits.slice(0, -scale);
  let fraction = scale === 0 ? '' : digits.slice(-scale);
  if (!fixed) fraction = fraction.replace(/0+$/u, '');
  const sign = negative ? '-' : '';
  return fraction.length === 0
    ? `${sign}${integer}`
    : `${sign}${integer}.${fraction}`;
}

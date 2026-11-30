import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import type { PresentationQuote } from '../money/presentation-conversion.js';
import { Investment } from './investment.js';
import { InvestmentCurrentValue } from './investment-current-value.js';
import {
  InvestmentEvent,
  type InvestmentEventKind,
} from './investment-event.js';
import { calculateInvestmentPosition } from './investment-position.js';
import { InvestmentType, type InvestmentTypeKey } from './investment-type.js';
import { consolidateNetWorth, convertedAmount } from './net-worth.js';

/**
 * Sprint 9 properties (US-058): INV-027 (aporte and resgate never change net
 * worth by themselves), INV-028 (cost, value and income stay apart), RN-072
 * (one final HALF_UP rounding) and INV-029 / INV-049 (conversion keeps the
 * original and an item without a quote is never counted as zero).
 */
const currencies = [
  Currency.create('BRL', 2),
  Currency.create('USD', 2),
  Currency.create('JPY', 0),
] as const;
const brl = currencies[0];
const at = new Date('2026-11-30T12:00:00.000Z');
const today = CivilDate.parse('2027-12-31');
const start = CivilDate.parse('2026-01-01');
const minor = fc.bigInt({ max: 10n ** 12n, min: 1n });
const quantity = fc.integer({ max: 1000, min: 1 });

type Step = Readonly<{
  kind: InvestmentEventKind;
  amount: bigint;
  quantity: number;
  account: boolean;
}>;

const step: fc.Arbitrary<Step> = fc.record({
  account: fc.boolean(),
  amount: minor,
  kind: fc.constantFrom<InvestmentEventKind>(
    'contribution',
    'contribution',
    'redemption',
    'yield',
    'dividend',
    'fee',
    'tax',
  ),
  quantity,
});

function investment(
  currency: Currency,
  type: InvestmentTypeKey = 'stock',
): Investment {
  return Investment.create({
    code: null,
    contractedRate: null,
    createdAt: at,
    currency,
    id: 'investment-id',
    institution: 'Corretora',
    liquidity: { kind: 'daily' },
    maturityDate: null,
    name: 'Ativo',
    ownerId: 'owner-id',
    startDate: start,
    type: InvestmentType.create(type),
  });
}

let sequence = 0;

function event(
  target: Investment,
  kind: InvestmentEventKind,
  amount: bigint,
  day: number,
  options: Readonly<{ quantity?: number | null; account?: boolean }> = {},
): InvestmentEvent {
  sequence += 1;
  const account =
    kind !== 'fee' && kind !== 'tax' && (options.account ?? false);
  const withQuantity =
    target.quantityScale !== null &&
    (kind === 'contribution' || kind === 'redemption');
  return InvestmentEvent.create({
    accountId: account ? 'account-id' : null,
    amount: Money.fromMinorUnits(amount, target.currency),
    createdAt: new Date(at.getTime() + sequence),
    id: `event-${String(sequence).padStart(8, '0')}`,
    investment: target,
    kind,
    note: null,
    occurredAt: new Date(Date.UTC(2026, 0, 2 + day, 12)),
    quantity: withQuantity ? String(options.quantity ?? 1) : null,
    timeZone: 'UTC',
    transactionId: account ? `entry-${String(sequence)}` : null,
    unitPrice: null,
  });
}

/** Valid history: a resgate never takes more than the quantity in custody. */
function history(
  target: Investment,
  steps: readonly Step[],
): Readonly<{ events: InvestmentEvent[]; held: number }> {
  let held = 0;
  const events = steps.map((item, day) => {
    let kind = item.kind;
    let units = item.quantity;
    if (kind === 'redemption') {
      if (held === 0) kind = 'contribution';
      else units = Math.min(units, held);
    }
    if (kind === 'contribution') held += units;
    if (kind === 'redemption') held -= units;
    return event(target, kind, item.amount, day, {
      account: item.account,
      quantity: units,
    });
  });
  return { events, held };
}

function report(
  target: Investment,
  amount: bigint,
  day: number,
): InvestmentCurrentValue {
  return InvestmentCurrentValue.report({
    amount: Money.fromMinorUnits(amount, target.currency),
    at,
    investment: target,
    referenceDate: start.addDays(day + 1),
    today,
  });
}

const steps = fc.array(step, { maxLength: 25, minLength: 1 });

describe('S09 invariants as properties', () => {
  it('INV-028: cost stays within the aportes and apart from value and income', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...currencies),
        steps,
        minor,
        minor,
        (currency, plan, first, second) => {
          const target = investment(currency);
          const { events, held } = history(target, plan);
          const day = Math.floor(plan.length / 2);
          const one = calculateInvestmentPosition({
            currentValue: report(target, first, day),
            events,
            investment: target,
            today,
          });
          const two = calculateInvestmentPosition({
            currentValue: report(target, second, day),
            events,
            investment: target,
            today,
          });
          const zero = Money.fromMinorUnits(0n, currency);
          expect(one.cost.compare(zero)).toBeGreaterThanOrEqual(0);
          expect(one.cost.compare(one.contributions)).toBeLessThanOrEqual(0);
          expect(one.quantity).toBe(String(held));
          // Only the effective value follows the declared value.
          expect(one.cost.equals(two.cost)).toBe(true);
          expect(one.incomeReceived.equals(two.incomeReceived)).toBe(true);
          expect(one.quantity).toBe(two.quantity);
          expect(
            two.effectiveValue.subtract(one.effectiveValue).toMinorUnits(),
          ).toBe(second - first);
          // Nominal result identity (ADR-044).
          expect(
            one.effectiveValue
              .add(one.redemptions)
              .add(one.incomePaidOut)
              .subtract(one.contributions)
              .subtract(one.fees)
              .subtract(one.taxes)
              .equals(one.nominalResult),
          ).toBe(true);
        },
      ),
    );
  });

  it('INV-028: reinvested income raises the value but never the cost', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...currencies),
        steps,
        minor,
        (currency, plan, income) => {
          const target = investment(currency);
          const { events } = history(target, plan);
          const before = calculateInvestmentPosition({
            currentValue: null,
            events,
            investment: target,
            today,
          });
          const after = calculateInvestmentPosition({
            currentValue: null,
            events: [...events, event(target, 'yield', income, plan.length)],
            investment: target,
            today,
          });
          expect(after.cost.equals(before.cost)).toBe(true);
          expect(
            after.effectiveValue.subtract(before.effectiveValue).toMinorUnits(),
          ).toBe(income);
          expect(
            after.incomeReinvested
              .subtract(before.incomeReinvested)
              .toMinorUnits(),
          ).toBe(income);
        },
      ),
    );
  });

  it('RN-072: the cost after a partial resgate is rounded once, HALF_UP', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...currencies),
        minor,
        fc.integer({ max: 1000, min: 2 }),
        fc.integer({ max: 999, min: 1 }),
        fc.integer({ max: 999, min: 1 }),
        (currency, amount, units, first, second) => {
          const target = investment(currency);
          const sold1 = Math.min(first, units - 1);
          const sold2 = Math.min(second, units - sold1);
          const position = calculateInvestmentPosition({
            currentValue: null,
            events: [
              event(target, 'contribution', amount, 0, { quantity: units }),
              event(target, 'redemption', 1n, 1, { quantity: sold1 }),
              event(target, 'redemption', 1n, 2, { quantity: sold2 }),
            ],
            investment: target,
            today,
          });
          const left = BigInt(units - sold1 - sold2);
          const exact =
            (amount * left * 2n + BigInt(units)) / (2n * BigInt(units));
          expect(position.cost.toMinorUnits()).toBe(exact);
        },
      ),
    );
  });

  it('INV-027: an aporte or resgate with account leaves net worth unchanged', () => {
    fc.assert(
      fc.property(
        steps,
        minor,
        fc.bigInt({ max: 10n ** 13n, min: 0n }),
        minor,
        fc.boolean(),
        (plan, reported, balance, moved, isAporte) => {
          const target = investment(brl);
          const { events, held } = history(target, plan);
          const value = report(target, reported, plan.length);
          const worth = (
            list: readonly InvestmentEvent[],
            accountBalance: bigint,
          ): string =>
            consolidateNetWorth({
              accounts: [
                {
                  balance: Money.fromMinorUnits(accountBalance, brl),
                  id: 'account-id',
                },
              ],
              at,
              investments: [
                {
                  effectiveValue: calculateInvestmentPosition({
                    currentValue: value,
                    events: list,
                    investment: target,
                    today,
                  }).effectiveValue,
                  id: target.id,
                },
              ],
              quotes: [],
            }).total.toDecimal();
          const aporte = isAporte || held === 0;
          const movement = event(
            target,
            aporte ? 'contribution' : 'redemption',
            moved,
            plan.length + 5,
            { account: true, quantity: aporte ? 1 : Math.min(1, held) },
          );
          const after = aporte ? balance - moved : balance + moved;
          expect(worth([...events, movement], after)).toBe(
            worth(events, balance),
          );
        },
      ),
    );
  });

  it('INV-029 / INV-049: conversion keeps the original and never counts a missing quote', () => {
    const usd: PresentationQuote = {
      effectiveAt: new Date('2026-11-01T00:00:00.000Z'),
      id: 'quote-usd',
      rate: '5.4321',
      source: 'Banco Central',
      sourceCurrencyCode: 'USD',
      targetCurrencyCode: 'BRL',
    };
    const lines = fc.array(
      fc.record({
        amount: fc.bigInt({ max: 10n ** 12n, min: -(10n ** 12n) }),
        code: fc.constantFrom('BRL', 'USD', 'EUR'),
      }),
      { maxLength: 12 },
    );
    fc.assert(
      fc.property(lines, lines, (accounts, investments) => {
        const money = (code: string, amount: bigint): Money =>
          Money.fromMinorUnits(amount, Currency.create(code, 2));
        const input = {
          accounts: accounts.map((line, index) => ({
            balance: money(line.code, line.amount),
            id: `a${String(index)}`,
          })),
          at,
          investments: investments.map((line, index) => ({
            effectiveValue: money(line.code, line.amount),
            id: `i${String(index)}`,
          })),
          quotes: [usd],
        };
        const worth = consolidateNetWorth(input);
        const items = [...worth.accounts, ...worth.investments];
        const originals = [
          ...input.accounts.map((line) => line.balance),
          ...input.investments.map((line) => line.effectiveValue),
        ];
        items.forEach((item, index) => {
          expect(item.original.equals(originals[index] ?? item.original)).toBe(
            true,
          );
        });
        const expected = items.reduce(
          (total, item) =>
            total + (convertedAmount(item)?.toMinorUnits() ?? 0n),
          0n,
        );
        expect(worth.total.toMinorUnits()).toBe(expected);
        expect(worth.unconvertedCount).toBe(
          originals.filter((value) => value.currency.code === 'EUR').length,
        );
        // Removing the items without a quote does not change the total.
        const quoted = consolidateNetWorth({
          ...input,
          accounts: input.accounts.filter(
            (line) => line.balance.currency.code !== 'EUR',
          ),
          investments: input.investments.filter(
            (line) => line.effectiveValue.currency.code !== 'EUR',
          ),
        });
        expect(quoted.total.equals(worth.total)).toBe(true);
      }),
    );
  });
});

import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import { Investment } from './investment.js';
import {
  InvalidInvestmentCurrentValueError,
  InvestmentCurrentValue,
} from './investment-current-value.js';
import {
  InvestmentEvent,
  type InvestmentEventKind,
} from './investment-event.js';
import { calculateInvestmentPosition } from './investment-position.js';
import { InvestmentType, type InvestmentTypeKey } from './investment-type.js';

const brl = Currency.create('BRL', 2);
const created = new Date('2026-11-27T12:00:00.000Z');
const today = CivilDate.parse('2026-11-30');
let sequence = 0;

function investment(type: InvestmentTypeKey = 'stock'): Investment {
  return Investment.create({
    code: null,
    contractedRate: null,
    createdAt: created,
    currency: brl,
    id: 'investment-id',
    institution: 'Corretora Exemplo',
    liquidity: { kind: 'daily' },
    maturityDate: null,
    name: 'Ativo',
    ownerId: 'owner-id',
    startDate: CivilDate.parse('2026-03-01'),
    type: InvestmentType.create(type),
  });
}

function event(
  kind: InvestmentEventKind,
  amount: string,
  date: string,
  options: Readonly<{
    quantity?: string | null;
    account?: boolean;
    type?: InvestmentTypeKey;
  }> = {},
): InvestmentEvent {
  sequence += 1;
  const withAccount = options.account ?? (kind !== 'fee' && kind !== 'tax');
  return InvestmentEvent.create({
    accountId: withAccount ? 'account-id' : null,
    amount: Money.fromDecimal(amount, brl),
    createdAt: new Date(created.getTime() + sequence),
    id: `event-${String(sequence).padStart(4, '0')}`,
    investment: investment(options.type),
    kind,
    note: null,
    occurredAt: new Date(`${date}T15:00:00.000Z`),
    quantity: options.quantity ?? null,
    timeZone: 'America/Sao_Paulo',
    transactionId: withAccount ? `entry-${String(sequence)}` : null,
    unitPrice: null,
  });
}

function reported(amount: string, date: string): InvestmentCurrentValue {
  return InvestmentCurrentValue.report({
    amount: Money.fromDecimal(amount, brl),
    at: created,
    investment: investment(),
    referenceDate: CivilDate.parse(date),
    today,
  });
}

describe('calculateInvestmentPosition (US-056, RF-054, INV-028)', () => {
  it('keeps the weighted average cost exact through a partial resgate', () => {
    const position = calculateInvestmentPosition({
      currentValue: null,
      events: [
        event('contribution', '1000.00', '2026-03-10', { quantity: '3' }),
        event('contribution', '500.00', '2026-03-11', { quantity: '3' }),
        // 1/6 of 1500.00 leaves 1250.00 of cost.
        event('redemption', '300.00', '2026-03-12', { quantity: '1' }),
      ],
      investment: investment(),
      today,
    });
    expect(position.quantity).toBe('5');
    expect(position.cost.toDecimal()).toBe('1250.00');
    expect(position.contributions.toDecimal()).toBe('1500.00');
    expect(position.redemptions.toDecimal()).toBe('300.00');
  });

  it('rounds the cost once at the end, HALF_UP', () => {
    const position = calculateInvestmentPosition({
      currentValue: null,
      events: [
        event('contribution', '100.00', '2026-03-10', { quantity: '3' }),
        event('redemption', '10.00', '2026-03-11', { quantity: '1' }),
        event('redemption', '10.00', '2026-03-12', { quantity: '1' }),
      ],
      investment: investment(),
      today,
    });
    // 100 × 2/3 × 1/2 = 33.333… → 33.33, not 66.67 / 2 = 33.335 → 33.34.
    expect(position.cost.toDecimal()).toBe('33.33');
    expect(position.quantity).toBe('1');
  });

  it('lowers the cost by the redeemed amount on types without quantity', () => {
    const position = calculateInvestmentPosition({
      currentValue: null,
      events: [
        event('contribution', '1000.00', '2026-03-10', { type: 'cdb' }),
        event('redemption', '400.00', '2026-04-10', { type: 'cdb' }),
        event('redemption', '900.00', '2026-05-10', { type: 'cdb' }),
      ],
      investment: investment('cdb'),
      today,
    });
    expect(position.quantity).toBeNull();
    expect(position.cost.toDecimal()).toBe('0.00');
  });

  it('uses the reported value plus later flows as the effective value', () => {
    const events = [
      event('contribution', '1000.00', '2026-03-10', { quantity: '10' }),
      event('dividend', '20.00', '2026-04-01', { account: false }),
      event('contribution', '500.00', '2026-05-10', { quantity: '5' }),
      event('redemption', '200.00', '2026-05-20', { quantity: '2' }),
      event('fee', '5.00', '2026-05-21'),
    ];
    const flowsOnly = calculateInvestmentPosition({
      currentValue: null,
      events,
      investment: investment(),
      today,
    });
    expect(flowsOnly.valueSource).toBe('flows-only');
    expect(flowsOnly.effectiveValue.toDecimal()).toBe('1320.00');

    const position = calculateInvestmentPosition({
      currentValue: reported('1100.00', '2026-04-30'),
      events,
      investment: investment(),
      today,
    });
    expect(position.valueSource).toBe('reported');
    // 1100 + 500 − 200; the fee does not change the effective value.
    expect(position.effectiveValue.toDecimal()).toBe('1400.00');
    expect(position.incomeReinvested.toDecimal()).toBe('20.00');
    expect(position.incomeReceived.toDecimal()).toBe('20.00');
    expect(position.fees.toDecimal()).toBe('5.00');
    // 1400 + 200 + 0 − 1500 − 5.
    expect(position.nominalResult.toDecimal()).toBe('95.00');
    expect(position.returnPercent).toBe('6.3333');
  });

  it('treats flows on the reference date as part of the declared value', () => {
    const position = calculateInvestmentPosition({
      currentValue: reported('1000.00', '2026-03-10'),
      events: [
        event('contribution', '1000.00', '2026-03-10', { quantity: '10' }),
        event('yield', '15.00', '2026-03-10', { account: false }),
      ],
      investment: investment(),
      today,
    });
    expect(position.effectiveValue.toDecimal()).toBe('1000.00');
    expect(position.cost.toDecimal()).toBe('1000.00');
    expect(position.incomeReinvested.toDecimal()).toBe('15.00');
  });

  it('counts income paid to an account in the result, not in the value', () => {
    const position = calculateInvestmentPosition({
      currentValue: reported('1000.00', '2026-03-31'),
      events: [
        event('contribution', '1000.00', '2026-03-10', { quantity: '10' }),
        event('interest', '30.00', '2026-04-15'),
        event('tax', '4.50', '2026-04-15'),
      ],
      investment: investment(),
      today,
    });
    expect(position.effectiveValue.toDecimal()).toBe('1000.00');
    expect(position.incomePaidOut.toDecimal()).toBe('30.00');
    expect(position.taxes.toDecimal()).toBe('4.50');
    expect(position.nominalResult.toDecimal()).toBe('25.50');
    expect(position.returnPercent).toBe('2.5500');
  });

  it('keeps an aporte or resgate alone neutral for the value (INV-027)', () => {
    const base = [
      event('contribution', '1000.00', '2026-03-10', { quantity: '10' }),
    ];
    const value = reported('1200.00', '2026-03-31');
    const before = calculateInvestmentPosition({
      currentValue: value,
      events: base,
      investment: investment(),
      today,
    });
    const after = calculateInvestmentPosition({
      currentValue: value,
      events: [
        ...base,
        event('contribution', '300.00', '2026-04-10', { quantity: '3' }),
      ],
      investment: investment(),
      today,
    });
    expect(
      after.effectiveValue.subtract(before.effectiveValue).toDecimal(),
    ).toBe('300.00');
    expect(after.nominalResult.equals(before.nominalResult)).toBe(true);
  });

  it('ignores trashed events and reports no return without aportes', () => {
    const trashed = event('contribution', '1000.00', '2026-03-10', {
      quantity: '10',
    });
    trashed.trash(new Date('2026-11-28T12:00:00.000Z'));
    const position = calculateInvestmentPosition({
      currentValue: null,
      events: [trashed],
      investment: investment(),
      today,
    });
    expect(position.quantity).toBe('0');
    expect(position.returnPercent).toBeNull();
    expect(position.daysInvested).toBe(274);
  });
});

describe('InvestmentCurrentValue (US-056, RN-074)', () => {
  it('versions every new declared value and refuses a repeated one', () => {
    const value = reported('1100.00', '2026-04-30');
    expect(value.version).toBe(1);
    value.change({
      amount: Money.fromDecimal('1150.00', brl),
      at: new Date('2026-11-28T12:00:00.000Z'),
      investment: investment(),
      referenceDate: CivilDate.parse('2026-05-31'),
      today,
    });
    expect(value.version).toBe(2);
    expect(value.toSnapshot()).toMatchObject({
      amount: { amount: '1150.00' },
      referenceDate: '2026-05-31',
    });
    expect(() => {
      value.change({
        amount: Money.fromDecimal('1150.00', brl),
        at: new Date('2026-11-29T12:00:00.000Z'),
        investment: investment(),
        referenceDate: CivilDate.parse('2026-05-31'),
        today,
      });
    }).toThrow(InvalidInvestmentCurrentValueError);
  });

  it('refuses a future date, a date before the start and another currency', () => {
    expect(() => reported('1.00', '2026-12-01')).toThrow(/future/u);
    expect(() => reported('1.00', '2026-02-28')).toThrow(/start date/u);
    expect(() =>
      InvestmentCurrentValue.report({
        amount: Money.fromDecimal('1.00', Currency.create('USD', 2)),
        at: created,
        investment: investment(),
        referenceDate: today,
        today,
      }),
    ).toThrow(/currency/u);
    expect(reported('0.00', '2026-11-30').amount.isZero()).toBe(true);
  });

  it('refuses a value for an archived investment', () => {
    const archived = investment();
    archived.archive(new Date('2026-11-28T12:00:00.000Z'));
    expect(() =>
      InvestmentCurrentValue.report({
        amount: Money.fromDecimal('1.00', brl),
        at: created,
        investment: archived,
        referenceDate: today,
        today,
      }),
    ).toThrow(/active investment/u);
  });
});

import {
  CivilDate,
  Currency,
  Investment,
  InvestmentEvent,
  InvestmentType,
  ManualExchangeQuote,
  Money,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { GetNetWorthUseCase } from './consolidate-net-worth.js';
import { InvestmentCalendar } from './report-investment-current-value.js';

const ownerId = 'owner-id';
const brl = Currency.create('BRL', 2);
const usd = Currency.create('USD', 2);
const now = new Date('2026-11-30T12:00:00.000Z');
const clock = { now: (): Date => now };

function investment(
  id: string,
  currency = brl,
  lifecycle: 'active' | 'trashed' = 'active',
): Investment {
  const created = Investment.create({
    code: null,
    contractedRate: null,
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    currency,
    id,
    institution: 'Corretora',
    liquidity: { kind: 'daily' },
    maturityDate: null,
    name: `Investimento ${id}`,
    ownerId,
    startDate: CivilDate.parse('2026-01-01'),
    type: InvestmentType.create('cdb'),
  });
  if (lifecycle === 'trashed') created.trash(now);
  return created;
}

function aporte(target: Investment, amount: string): InvestmentEvent {
  return InvestmentEvent.create({
    accountId: null,
    amount: Money.fromDecimal(amount, target.currency),
    createdAt: now,
    id: `event-${target.id}`,
    investment: target,
    kind: 'contribution',
    note: null,
    occurredAt: new Date('2026-03-10T15:00:00.000Z'),
    quantity: null,
    timeZone: 'America/Sao_Paulo',
    transactionId: null,
    unitPrice: null,
  });
}

describe('GetNetWorthUseCase (US-057, RF-055)', () => {
  it('adds accounts and investments, skips the trash and keeps unquoted items apart', async () => {
    const cdb = investment('cdb');
    const old = investment('old');
    const oldAporte = aporte(old, '900.00');
    const trashed = investment('old', brl, 'trashed');
    const abroad = investment('abroad', usd);
    const events = new Map([
      [cdb.id, [aporte(cdb, '1500.00')]],
      [trashed.id, [oldAporte]],
      [abroad.id, [aporte(abroad, '100.00')]],
    ]);
    const view = await new GetNetWorthUseCase(
      {
        execute: () =>
          Promise.resolve({
            accountBalances: [
              {
                accountId: 'account',
                balance: Money.fromDecimal('3500.00', brl),
              },
            ],
            brlConsolidation: {
              reason: 'conversion-policy-pending',
              status: 'unavailable',
            },
            totalsByCurrency: [],
          }),
      },
      { listForOwner: () => Promise.resolve([cdb, trashed, abroad]) },
      {
        listForInvestment: (id: string) =>
          Promise.resolve(events.get(id) ?? []),
      },
      { listForOwner: () => Promise.resolve([]) },
      { execute: () => Promise.resolve([]) },
      new InvestmentCalendar({ findById: () => Promise.resolve(null) }, clock),
      clock,
    ).execute(ownerId);

    expect(view.investments.map(({ investment: item }) => item.id)).toEqual([
      'cdb',
      'abroad',
    ]);
    expect(view.netWorth.investedTotal.toDecimal()).toBe('1500.00');
    expect(view.netWorth.total.toDecimal()).toBe('5000.00');
    expect(view.netWorth.unconvertedCount).toBe(1);
  });

  it('converts a foreign position with the manual quote', async () => {
    const abroad = investment('abroad', usd);
    const quote = ManualExchangeQuote.create({
      authorId: ownerId,
      effectiveAt: new Date('2026-11-01T12:00:00.000Z'),
      id: 'quote',
      ownerId,
      rate: '5',
      recordedAt: new Date('2026-11-01T12:00:00.000Z'),
      source: 'Banco Central',
      sourceCurrencyCode: 'USD',
      targetCurrencyCode: 'BRL',
      version: 1,
    });
    const view = await new GetNetWorthUseCase(
      {
        execute: () =>
          Promise.resolve({
            accountBalances: [],
            brlConsolidation: {
              balance: Money.fromMinorUnits(0n, brl),
              status: 'available',
            },
            totalsByCurrency: [],
          }),
      },
      { listForOwner: () => Promise.resolve([abroad]) },
      { listForInvestment: () => Promise.resolve([aporte(abroad, '100.00')]) },
      { listForOwner: () => Promise.resolve([]) },
      { execute: () => Promise.resolve([quote]) },
      new InvestmentCalendar({ findById: () => Promise.resolve(null) }, clock),
      clock,
    ).execute(ownerId);
    expect(view.netWorth.investedTotal.toDecimal()).toBe('500.00');
    expect(view.netWorth.investments[0]?.original.toDecimal()).toBe('100.00');
  });
});

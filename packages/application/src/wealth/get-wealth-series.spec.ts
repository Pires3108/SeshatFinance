import { CivilDate, Currency, Money } from '@seshat/domain';
import { describe, expect, it, vi } from 'vitest';

import {
  GetWealthSeriesUseCase,
  InvalidWealthSeriesQueryError,
  wealthSeriesBuckets,
  type WealthSeriesInvestment,
  type WealthSeriesQuery,
  type WealthSeriesRead,
} from './get-wealth-series.js';

const owner = '11111111-1111-4111-8111-111111111111';
const brl = Currency.create('BRL', 2);
const usd = Currency.create('USD', 2);
const date = (value: string): CivilDate => CivilDate.parse(value);
const money = (value: string, currency = brl): Money =>
  Money.fromDecimal(value, currency);
const empty: WealthSeriesRead = {
  balanceChanges: [],
  flows: [],
  investments: [],
  openingBalances: [],
};

function useCase(read: WealthSeriesRead = empty): {
  series: GetWealthSeriesUseCase;
  readSeries: ReturnType<typeof vi.fn>;
} {
  const readSeries = vi.fn<
    (query: WealthSeriesQuery) => Promise<WealthSeriesRead>
  >(() => Promise.resolve(read));
  return { readSeries, series: new GetWealthSeriesUseCase({ readSeries }) };
}

describe('wealth series buckets (US-067)', () => {
  it('splits a period into ordered months without gaps, clipping both ends', () => {
    const buckets = wealthSeriesBuckets(
      'month',
      date('2026-01-15'),
      date('2026-04-10'),
    );
    expect(
      buckets.map(({ key, from, to }) => [key, from.toString(), to.toString()]),
    ).toEqual([
      ['2026-01', '2026-01-15', '2026-02-01'],
      ['2026-02', '2026-02-01', '2026-03-01'],
      ['2026-03', '2026-03-01', '2026-04-01'],
      ['2026-04', '2026-04-01', '2026-04-10'],
    ]);
  });

  it('crosses the year boundary in months and splits years', () => {
    expect(
      wealthSeriesBuckets('month', date('2025-12-01'), date('2026-02-01')).map(
        ({ key }) => key,
      ),
    ).toEqual(['2025-12', '2026-01']);
    expect(
      wealthSeriesBuckets('year', date('2024-01-01'), date('2027-01-01')).map(
        ({ key }) => key,
      ),
    ).toEqual(['2024', '2025', '2026']);
  });

  it('accepts exactly 36 months and 20 years and rejects one more', () => {
    expect(
      wealthSeriesBuckets('month', date('2024-01-01'), date('2027-01-01')),
    ).toHaveLength(36);
    expect(() =>
      wealthSeriesBuckets('month', date('2024-01-01'), date('2027-01-02')),
    ).toThrow(InvalidWealthSeriesQueryError);
    expect(
      wealthSeriesBuckets('year', date('2007-01-01'), date('2027-01-01')),
    ).toHaveLength(20);
    expect(() =>
      wealthSeriesBuckets('year', date('2006-12-31'), date('2027-01-01')),
    ).toThrow(InvalidWealthSeriesQueryError);
  });
});

describe('GetWealthSeriesUseCase (US-067)', () => {
  it.each([
    { granularity: 'week', from: '2026-01-01', to: '2026-02-01' },
    { granularity: 'month', from: '2026-02-01', to: '2026-02-01' },
    { granularity: 'month', from: '2026-03-01', to: '2026-02-01' },
    { granularity: 'month', from: '2026-02-30', to: '2026-03-01' },
    { granularity: 'month', from: '2020-01-01', to: '2026-01-01' },
  ])('rejects $granularity $from..$to before reading', async (command) => {
    const { readSeries, series } = useCase();
    await expect(
      series.execute({ actorId: owner, ...command }),
    ).rejects.toThrow(InvalidWealthSeriesQueryError);
    expect(readSeries).not.toHaveBeenCalled();
  });

  it('rejects malformed or too many filter ids', async () => {
    const { series } = useCase();
    await expect(
      series.execute({
        accountIds: ['not-a-uuid'],
        actorId: owner,
        from: '2026-01-01',
        granularity: 'month',
        to: '2026-02-01',
      }),
    ).rejects.toThrow(InvalidWealthSeriesQueryError);
  });

  it('passes the owner, deduplicated lower-case ids and the parsed period', async () => {
    const { readSeries, series } = useCase();
    const upper = 'A1111111-1111-4111-8111-111111111111';
    await series.execute({
      accountIds: [upper, upper.toLowerCase()],
      actorId: owner,
      categoryIds: [],
      from: '2026-01-01',
      granularity: 'month',
      to: '2026-03-01',
    });
    const query = readSeries.mock.calls[0]?.[0] as WealthSeriesQuery;
    expect(query.ownerId).toBe(owner);
    expect(query.accountIds).toEqual([upper.toLowerCase()]);
    expect(query.categoryIds).toBeUndefined();
    expect(query.from.toString()).toBe('2026-01-01');
    expect(query.to.toString()).toBe('2026-03-01');
  });

  it('returns no series for an owner without data', async () => {
    const { series } = useCase();
    const result = await series.execute({
      actorId: owner,
      from: '2026-01-01',
      granularity: 'month',
      to: '2026-04-01',
    });
    expect(result.series).toEqual([]);
  });

  it('fills empty buckets with zeros and carries the balance forward', async () => {
    const { series } = useCase({
      balanceChanges: [
        { bucketKey: '2026-02', net: money('-30.00') },
        { bucketKey: '2026-02', net: money('5.00', usd) },
      ],
      flows: [
        {
          bucketKey: '2026-02',
          expense: money('50.00'),
          income: money('20.00'),
        },
        {
          bucketKey: '2026-02',
          expense: money('0.00', usd),
          income: money('5.00', usd),
        },
      ],
      investments: [],
      openingBalances: [money('100.00'), money('10.00')],
    });
    const result = await series.execute({
      actorId: owner,
      from: '2026-01-01',
      granularity: 'month',
      to: '2026-04-01',
    });
    expect(result.series.map(({ currency }) => currency.code)).toEqual([
      'BRL',
      'USD',
    ]);
    const [real, dollar] = result.series;
    expect(
      real?.points.map((point) => [
        point.key,
        point.income.toDecimal(),
        point.expense.toDecimal(),
        point.net.toDecimal(),
        point.balance.toDecimal(),
        point.investmentNetFlow.toDecimal(),
        point.investmentPosition?.toDecimal(),
        point.positionUnavailable,
      ]),
    ).toEqual([
      ['2026-01', '0.00', '0.00', '0.00', '110.00', '0.00', '0.00', false],
      ['2026-02', '20.00', '50.00', '-30.00', '80.00', '0.00', '0.00', false],
      ['2026-03', '0.00', '0.00', '0.00', '80.00', '0.00', '0.00', false],
    ]);
    expect(dollar?.points.map((point) => point.balance.toDecimal())).toEqual([
      '0.00',
      '5.00',
      '5.00',
    ]);
  });

  it('derives the position from the valuation and flags buckets before it', async () => {
    const fund: WealthSeriesInvestment = {
      currency: brl,
      events: [
        {
          amount: money('1000.00'),
          kind: 'contribution',
          occurredOn: date('2026-01-10'),
          reinvested: false,
        },
        {
          amount: money('200.00'),
          kind: 'contribution',
          occurredOn: date('2026-03-05'),
          reinvested: false,
        },
        {
          amount: money('15.00'),
          kind: 'income',
          occurredOn: date('2026-03-20'),
          reinvested: true,
        },
        {
          amount: money('40.00'),
          kind: 'income',
          occurredOn: date('2026-03-21'),
          reinvested: false,
        },
        {
          amount: money('100.00'),
          kind: 'redemption',
          occurredOn: date('2026-04-02'),
          reinvested: false,
        },
      ],
      id: 'f1111111-1111-4111-8111-111111111111',
      startDate: date('2026-01-10'),
      valuation: {
        amount: money('1050.00'),
        referenceDate: date('2026-02-28'),
      },
    };
    const later: WealthSeriesInvestment = {
      currency: brl,
      events: [],
      id: 'f2222222-2222-4222-8222-222222222222',
      startDate: date('2026-05-01'),
      valuation: null,
    };
    const { series } = useCase({ ...empty, investments: [fund, later] });
    const result = await series.execute({
      actorId: owner,
      from: '2025-12-01',
      granularity: 'month',
      to: '2026-06-01',
    });
    expect(
      result.series[0]?.points.map((point) => [
        point.key,
        point.investmentContributions.toDecimal(),
        point.investmentRedemptions.toDecimal(),
        point.investmentPosition?.toDecimal() ?? null,
        point.positionUnavailable,
        point.positionMissingCount,
      ]),
    ).toEqual([
      // Before the investment started: nothing to value.
      ['2025-12', '0.00', '0.00', '0.00', false, 0],
      // Started, valuation dated later: never inferred from the flows.
      ['2026-01', '1000.00', '0.00', null, true, 1],
      ['2026-02', '0.00', '0.00', '1050.00', false, 0],
      // + contribution + reinvested income; paid-out income is not.
      ['2026-03', '200.00', '0.00', '1265.00', false, 0],
      ['2026-04', '0.00', '100.00', '1165.00', false, 0],
      // A second investment without valuation makes the bucket unavailable.
      ['2026-05', '0.00', '0.00', null, true, 1],
    ]);
  });
});

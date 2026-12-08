import {
  ResolveAuthenticatedActorUseCase,
  type WealthSeriesQuery,
  type WealthSeriesRead,
} from '@seshat/application';
import { CivilDate, Currency, Money } from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { LazyWealthSeriesReader } from '../src/wealth/lazy-wealth-series-reader.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ownAccount = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const brl = Currency.create('BRL', 2);

/**
 * US-067 HTTP boundary: the actor comes only from the bearer token, the
 * query is validated before the use case, the period is capped, and every
 * bucket of the period is returned as plain tabular data (RNF-043).
 */
describe('Wealth series HTTP boundary', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockResolvedValue({ id: actorId }),
  };
  const readSeries = vi.fn(
    (query: WealthSeriesQuery): Promise<WealthSeriesRead> =>
      Promise.resolve({
        balanceChanges:
          query.ownerId === actorId
            ? [{ bucketKey: '2026-02', net: Money.fromDecimal('-30.00', brl) }]
            : [],
        flows: [
          {
            bucketKey: '2026-02',
            expense: Money.fromDecimal('50.00', brl),
            income: Money.fromDecimal('20.00', brl),
          },
        ],
        investments: [
          {
            currency: brl,
            events: [],
            id: 'f1111111-1111-4111-8111-111111111111',
            startDate: CivilDate.parse('2026-01-10'),
            valuation: {
              amount: Money.fromDecimal('1000.00', brl),
              referenceDate: CivilDate.parse('2026-02-28'),
            },
          },
        ],
        openingBalances: [Money.fromDecimal('100.00', brl)],
      }),
  );

  beforeEach(async (): Promise<void> => {
    resolveActor.execute.mockClear();
    readSeries.mockClear();
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(LazyWealthSeriesReader)
      .useValue({ readSeries })
      .compile();
    application = testingModule.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
  });

  afterEach(async (): Promise<void> => {
    await application.close();
  });

  function get(
    query: string,
    authorized = true,
  ): ReturnType<NestFastifyApplication['inject']> {
    return application.inject({
      headers: authorized ? { authorization: 'Bearer actor-token' } : {},
      method: 'GET',
      url: `/api/v1/wealth/series?${query}`,
    });
  }

  it('requires a bearer token', async () => {
    const response = await get(
      'granularity=month&from=2026-01-01&to=2026-04-01',
      false,
    );
    expect(response.statusCode).toBe(401);
    expect(readSeries).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing granularity', 'from=2026-01-01&to=2026-04-01'],
    [
      'an unknown granularity',
      'granularity=week&from=2026-01-01&to=2026-04-01',
    ],
    ['a malformed date', 'granularity=month&from=2026-1-1&to=2026-04-01'],
    ['an empty period', 'granularity=month&from=2026-04-01&to=2026-04-01'],
    [
      'a malformed id',
      'granularity=month&from=2026-01-01&to=2026-04-01&accountId=x',
    ],
    [
      'an unknown parameter',
      'granularity=month&from=2026-01-01&to=2026-04-01&sort=date',
    ],
  ])('rejects %s with 400', async (_name, query) => {
    const response = await get(query);
    expect(response.statusCode).toBe(400);
    expect(readSeries).not.toHaveBeenCalled();
  });

  it.each([
    ['37 months', 'granularity=month&from=2024-01-01&to=2027-02-01'],
    ['21 years', 'granularity=year&from=2006-01-01&to=2027-01-01'],
  ])('rejects a range over the cap (%s) with 400', async (_name, query) => {
    const response = await get(query);
    expect(response.statusCode).toBe(400);
    expect(readSeries).not.toHaveBeenCalled();
  });

  it('returns every bucket of the period for the bearer actor', async () => {
    const response = await get(
      `granularity=month&from=2026-01-15&to=2026-04-01&accountId=${ownAccount}&accountId=${ownAccount.toUpperCase()}`,
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const query = readSeries.mock.calls[0]?.[0];
    expect(query?.ownerId).toBe(actorId);
    expect(query?.accountIds).toEqual([ownAccount]);
    expect(response.json()).toEqual({
      from: '2026-01-15',
      granularity: 'month',
      series: [
        {
          buckets: [
            {
              balance: '100.00',
              expense: '0.00',
              from: '2026-01-15',
              income: '0.00',
              investmentContributions: '0.00',
              investmentNetFlow: '0.00',
              investmentPosition: null,
              investmentRedemptions: '0.00',
              net: '0.00',
              period: '2026-01',
              positionMissingCount: 1,
              positionUnavailable: true,
              to: '2026-02-01',
            },
            {
              balance: '70.00',
              expense: '50.00',
              from: '2026-02-01',
              income: '20.00',
              investmentContributions: '0.00',
              investmentNetFlow: '0.00',
              investmentPosition: '1000.00',
              investmentRedemptions: '0.00',
              net: '-30.00',
              period: '2026-02',
              positionMissingCount: 0,
              positionUnavailable: false,
              to: '2026-03-01',
            },
            {
              balance: '70.00',
              expense: '0.00',
              from: '2026-03-01',
              income: '0.00',
              investmentContributions: '0.00',
              investmentNetFlow: '0.00',
              investmentPosition: '1000.00',
              investmentRedemptions: '0.00',
              net: '0.00',
              period: '2026-03',
              positionMissingCount: 0,
              positionUnavailable: false,
              to: '2026-04-01',
            },
          ],
          currencyCode: 'BRL',
          currencyMinorUnitScale: 2,
        },
      ],
      to: '2026-04-01',
    });
  });
});

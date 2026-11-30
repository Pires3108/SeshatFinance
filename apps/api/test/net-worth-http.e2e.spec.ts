import {
  GetNetWorthUseCase,
  ResolveAuthenticatedActorUseCase,
} from '@seshat/application';
import { consolidateNetWorth, Currency, Money } from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const actorId = 'actor-n1';
const auth = { authorization: 'Bearer actor-n1-token' };
const at = new Date('2026-11-30T12:00:00.000Z');
const accountId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
const euroAccountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';

describe('Net worth HTTP contract (US-057)', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockResolvedValue({ id: actorId }),
  };
  const read = { execute: vi.fn<GetNetWorthUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    read.execute.mockReset().mockResolvedValue({
      at,
      investments: [],
      netWorth: consolidateNetWorth({
        accounts: [
          {
            balance: Money.fromDecimal('3500.00', Currency.create('BRL', 2)),
            id: accountId,
          },
          {
            balance: Money.fromDecimal('200.00', Currency.create('EUR', 2)),
            id: euroAccountId,
          },
        ],
        at,
        investments: [],
        quotes: [],
      }),
    });
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(GetNetWorthUseCase)
      .useValue(read)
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

  it('returns BRL totals and keeps unquoted items apart', async () => {
    const response = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/net-worth',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      accounts: [
        {
          amount: '3500.00',
          conversionStatus: 'same-currency',
          convertedAmount: '3500.00',
          id: accountId,
          quote: null,
        },
        {
          amount: '200.00',
          conversionStatus: 'unavailable',
          convertedAmount: null,
          currencyCode: 'EUR',
        },
      ],
      accountsTotal: '3500.00',
      at: at.toISOString(),
      currencyCode: 'BRL',
      investedTotal: '0.00',
      total: '3500.00',
      unconvertedCount: 1,
    });
    expect(read.execute).toHaveBeenCalledWith(actorId);
  });
});

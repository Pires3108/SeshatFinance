import {
  InvestmentCurrentValueVersionConflictError,
  InvestmentNotFoundError,
  InvestmentUnavailableForValueError,
  ReadInvestmentPositionUseCase,
  ReportInvestmentCurrentValueUseCase,
  ResolveAuthenticatedActorUseCase,
  type InvestmentPositionView,
} from '@seshat/application';
import {
  calculateInvestmentPosition,
  CivilDate,
  Currency,
  Investment,
  InvestmentCurrentValue,
  InvestmentType,
  Money,
} from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const actorId = 'actor-p1';
const investmentId = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const key = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const auth = { authorization: 'Bearer actor-p1-token' };
const brl = Currency.create('BRL', 2);
const today = CivilDate.parse('2026-11-30');

function view(): InvestmentPositionView {
  const investment = Investment.create({
    code: 'PETR4',
    contractedRate: null,
    createdAt: new Date('2026-11-27T12:00:00Z'),
    currency: brl,
    id: investmentId,
    institution: 'Corretora Exemplo',
    liquidity: { days: 2, kind: 'd-plus' },
    maturityDate: null,
    name: 'Petrobras PN',
    ownerId: actorId,
    startDate: CivilDate.parse('2026-03-02'),
    type: InvestmentType.create('stock'),
  });
  const currentValue = InvestmentCurrentValue.report({
    amount: Money.fromDecimal('1600.00', brl),
    at: new Date('2026-11-30T12:00:00Z'),
    investment,
    referenceDate: CivilDate.parse('2026-11-30'),
    today,
  });
  return {
    currentValue,
    investment,
    position: calculateInvestmentPosition({
      currentValue,
      events: [],
      investment,
      today,
    }),
  };
}

const url = `/api/v1/investments/${investmentId}`;
const body = {
  amount: '1600.00',
  expectedVersion: 0,
  referenceDate: '2026-11-30',
};

describe('Investment position HTTP contract (US-056)', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockResolvedValue({ id: actorId }),
  };
  const read = { execute: vi.fn<ReadInvestmentPositionUseCase['execute']>() };
  const report = {
    execute: vi.fn<ReportInvestmentCurrentValueUseCase['execute']>(),
  };

  beforeEach(async (): Promise<void> => {
    read.execute.mockReset().mockResolvedValue(view());
    const declared = view().currentValue;
    if (declared === null) throw new Error('Fixture needs a current value.');
    report.execute.mockReset().mockResolvedValue(declared);
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(ReadInvestmentPositionUseCase)
      .useValue(read)
      .overrideProvider(ReportInvestmentCurrentValueUseCase)
      .useValue(report)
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

  it('reads cost, value and return as separate decimal strings', async () => {
    const response = await application.inject({
      headers: auth,
      method: 'GET',
      url: `${url}/position`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      cost: '0.00',
      currencyCode: 'BRL',
      currentValue: {
        amount: '1600.00',
        referenceDate: '2026-11-30',
        version: 1,
      },
      currentValueVersion: 1,
      effectiveValue: '1600.00',
      investmentId,
      quantity: '0',
      returnPercent: null,
      valueSource: 'reported',
    });
  });

  it('declares the current value with a key and returns the position', async () => {
    const response = await application.inject({
      headers: { ...auth, 'idempotency-key': key },
      method: 'PUT',
      payload: body,
      url: `${url}/current-value`,
    });
    expect(response.statusCode).toBe(200);
    expect(report.execute).toHaveBeenCalledWith({
      ...body,
      actorId,
      idempotencyKey: key,
      investmentId,
    });
    expect(response.json()).toMatchObject({ effectiveValue: '1600.00' });

    const missingKey = await application.inject({
      headers: auth,
      method: 'PUT',
      payload: body,
      url: `${url}/current-value`,
    });
    expect(missingKey.statusCode).toBe(400);
    const numeric = await application.inject({
      headers: { ...auth, 'idempotency-key': key },
      method: 'PUT',
      payload: { ...body, amount: 1600 },
      url: `${url}/current-value`,
    });
    expect(numeric.statusCode).toBe(400);
  });

  it('maps not found, version conflict and inactive investment', async () => {
    read.execute.mockRejectedValueOnce(new InvestmentNotFoundError());
    const missing = await application.inject({
      headers: auth,
      method: 'GET',
      url: `${url}/position`,
    });
    expect(missing.statusCode).toBe(404);

    for (const [error, status] of [
      [new InvestmentCurrentValueVersionConflictError(), 409],
      [new InvestmentUnavailableForValueError(), 422],
    ] as const) {
      report.execute.mockRejectedValueOnce(error);
      const response = await application.inject({
        headers: { ...auth, 'idempotency-key': key },
        method: 'PUT',
        payload: body,
        url: `${url}/current-value`,
      });
      expect(response.statusCode).toBe(status);
    }
  });
});

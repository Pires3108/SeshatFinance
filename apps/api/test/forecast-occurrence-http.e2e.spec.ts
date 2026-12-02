import {
  CreateRecurrenceRuleUseCase,
  ForecastCalendar,
  ListForecastOccurrencesUseCase,
  PreviewRecurrenceOccurrencesUseCase,
  RecurrenceForecastSource,
  ResolveAuthenticatedActorUseCase,
} from '@seshat/application';
import { CivilDate, Currency, Money, RecurrenceRule } from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const ownerId = 'actor-f1';
const otherId = 'actor-f2';
const ruleId = '1d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const otherRuleId = '2d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const auth = { authorization: 'Bearer actor-f1-token' };
const otherAuth = { authorization: 'Bearer actor-f2-token' };
// 2026-11-30 12:00 in São Paulo.
const now = new Date('2026-11-30T15:00:00.000Z');
const clock = { now: (): Date => now };
const brl = Currency.create('BRL', 2);

function rule(id: string, owner: string, description: string): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: new Date('2026-11-01T12:00:00.000Z'),
    id,
    ownerId: owner,
    startOn: CivilDate.parse('2026-12-05'),
    terms: {
      accountId: null,
      amount: Money.fromDecimal('50.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      customUnit: null,
      description,
      endOn: null,
      frequency: 'monthly',
      intervalCount: 1,
      kind: 'expense',
      mandatory: true,
      missingDayPolicy: 'last-valid-day',
      occurrenceCount: null,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
  });
}

const rules = [
  rule(ruleId, ownerId, 'Academia'),
  rule(otherRuleId, otherId, 'Outro titular'),
];
const repository = {
  listForProjection: vi.fn(
    (owner: string): Promise<readonly RecurrenceRule[]> =>
      Promise.resolve(rules.filter((item) => item.ownerId === owner)),
  ),
};
const calendar = new ForecastCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);

const draft = {
  amount: '50.00',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Academia',
  frequency: 'monthly',
  kind: 'expense',
  mandatory: true,
  startOn: '2027-01-31',
};

describe('Forecast occurrences HTTP contract (US-060)', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockImplementation((token) =>
        Promise.resolve({
          id: token === 'actor-f2-token' ? otherId : ownerId,
        }),
      ),
  };
  const create = { execute: vi.fn<CreateRecurrenceRuleUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    repository.listForProjection.mockClear();
    create.execute.mockReset();
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(CreateRecurrenceRuleUseCase)
      .useValue(create)
      .overrideProvider(ListForecastOccurrencesUseCase)
      .useValue(
        new ListForecastOccurrencesUseCase(
          [new RecurrenceForecastSource(repository)],
          calendar,
        ),
      )
      .overrideProvider(PreviewRecurrenceOccurrencesUseCase)
      .useValue(new PreviewRecurrenceOccurrencesUseCase(calendar, clock))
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

  it('requires authentication', async () => {
    for (const [method, url] of [
      ['GET', '/api/v1/forecast/occurrences'],
      ['POST', '/api/v1/recurrences/preview'],
    ] as const) {
      const response = await application.inject({ method, url });
      expect(response.statusCode).toBe(401);
    }
    expect(repository.listForProjection).not.toHaveBeenCalled();
  });

  it('lists the full horizon by default with decimal strings and per-currency totals', async () => {
    const response = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/forecast/occurrences',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      occurrences: { id: string; ruleId: string }[];
    }>();
    expect(body).toMatchObject({
      from: '2026-11-30',
      horizonEnd: '2027-11-30',
      to: '2027-11-30',
      totals: [
        {
          currencyCode: 'BRL',
          currencyMinorUnitScale: 2,
          expense: '600.00',
          income: '0.00',
        },
      ],
    });
    expect(body.occurrences).toHaveLength(12);
    expect(body.occurrences[0]).toEqual({
      accountId: null,
      amount: '50.00',
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Academia',
      dueAt: null,
      eventId: null,
      id: `r.${ruleId}.1.2026-12-05`,
      kind: 'expense',
      mandatory: true,
      rescheduledFrom: null,
      ruleId,
      ruleVersion: 1,
      scheduledOn: '2026-12-05',
      source: 'recurrence',
      subcategoryId: null,
      timeZone: 'America/Sao_Paulo',
    });
  });

  it('returns only the occurrences of the authenticated holder', async () => {
    const response = await application.inject({
      headers: otherAuth,
      method: 'GET',
      url: '/api/v1/forecast/occurrences?from=2026-12-01&to=2027-01-01',
    });
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json<{ occurrences: { ruleId: string }[] }>()
        .occurrences.map((item) => item.ruleId),
    ).toEqual([otherRuleId]);
    expect(repository.listForProjection).toHaveBeenCalledWith(
      otherId,
      expect.anything(),
    );
    expect(repository.listForProjection).not.toHaveBeenCalledWith(
      ownerId,
      expect.anything(),
    );
  });

  it('accepts a window ending at the horizon end and is deterministic', async () => {
    const url = '/api/v1/forecast/occurrences?from=2027-11-01&to=2027-11-30';
    const first = await application.inject({
      headers: auth,
      method: 'GET',
      url,
    });
    const second = await application.inject({
      headers: auth,
      method: 'GET',
      url,
    });
    expect(first.statusCode).toBe(200);
    expect(second.body).toBe(first.body);
    expect(first.json()).toMatchObject({
      from: '2027-11-01',
      occurrences: [{ id: `r.${ruleId}.1.2027-11-05` }],
      to: '2027-11-30',
    });
  });

  it('answers 422 beyond the horizon, before today, for an empty window and an impossible date', async () => {
    for (const query of [
      'to=2027-12-01',
      'from=2026-11-29',
      'from=2027-01-10&to=2027-01-10',
      'from=2027-01-11&to=2027-01-10',
      'from=2027-02-30',
    ]) {
      const response = await application.inject({
        headers: auth,
        method: 'GET',
        url: `/api/v1/forecast/occurrences?${query}`,
      });
      expect(response.statusCode, query).toBe(422);
      expect(response.json()).toMatchObject({
        error: { code: 'UNPROCESSABLE_REQUEST' },
      });
    }
  });

  it('answers 422 FORECAST_WINDOW_TOO_LARGE instead of truncating, and serves a narrower window', async () => {
    const many = Array.from({ length: 14 }, (_, index) =>
      RecurrenceRule.create({
        createdAt: new Date('2026-11-01T12:00:00.000Z'),
        id: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
        ownerId,
        startOn: CivilDate.parse('2026-11-30'),
        terms: {
          ...rule(ruleId, ownerId, 'Diária').latestTerms(),
          frequency: 'daily',
        },
        timeZone: 'America/Sao_Paulo',
      }),
    );
    repository.listForProjection.mockImplementation((owner) =>
      Promise.resolve(many.filter((item) => item.ownerId === owner)),
    );
    try {
      const wide = await application.inject({
        headers: auth,
        method: 'GET',
        url: '/api/v1/forecast/occurrences',
      });
      expect(wide.statusCode).toBe(422);
      expect(wide.json()).toMatchObject({
        error: {
          code: 'FORECAST_WINDOW_TOO_LARGE',
          message:
            'O período tem ocorrências demais. Escolha um intervalo menor.',
        },
      });
      const narrow = await application.inject({
        headers: auth,
        method: 'GET',
        url: '/api/v1/forecast/occurrences?to=2027-01-01',
      });
      expect(narrow.statusCode).toBe(200);
      expect(
        narrow.json<{ occurrences: unknown[] }>().occurrences,
      ).toHaveLength(14 * 32);
    } finally {
      repository.listForProjection.mockImplementation((owner) =>
        Promise.resolve(rules.filter((item) => item.ownerId === owner)),
      );
    }
  });

  it('answers 400 for malformed dates and unknown parameters', async () => {
    for (const query of ['from=30-11-2026', 'to=2027', 'limit=10']) {
      const response = await application.inject({
        headers: auth,
        method: 'GET',
        url: `/api/v1/forecast/occurrences?${query}`,
      });
      expect(response.statusCode, query).toBe(400);
    }
  });

  it('previews an unsaved rule without writing anything', async () => {
    const response = await application.inject({
      headers: auth,
      method: 'POST',
      payload: { ...draft, frequency: 'daily', startOn: '2026-12-01' },
      url: '/api/v1/recurrences/preview',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ occurrences: string[]; horizonEnd: string }>();
    expect(body.horizonEnd).toBe('2027-11-30');
    expect(body.occurrences).toHaveLength(12);
    expect(body.occurrences[0]).toBe('2026-12-01');
    const monthly = await application.inject({
      headers: auth,
      method: 'POST',
      payload: draft,
      url: '/api/v1/recurrences/preview',
    });
    expect(monthly.json()).toEqual({
      horizonEnd: '2027-11-30',
      occurrences: [
        '2027-01-31',
        '2027-02-28',
        '2027-03-31',
        '2027-04-30',
        '2027-05-31',
        '2027-06-30',
        '2027-07-31',
        '2027-08-31',
        '2027-09-30',
        '2027-10-31',
      ],
    });
    expect(create.execute).not.toHaveBeenCalled();
    expect(repository.listForProjection).not.toHaveBeenCalled();
  });

  it('validates the preview like a creation', async () => {
    for (const [payload, status] of [
      [{ ...draft, amount: 50 }, 400],
      [{ ...draft, autoPay: true }, 400],
      [{ ...draft, endOn: '2027-12-31', occurrenceCount: 2 }, 422],
      [{ ...draft, amount: '0.00' }, 422],
      [{ ...draft, startOn: '2027-02-30' }, 422],
    ] as const) {
      const response = await application.inject({
        headers: auth,
        method: 'POST',
        payload,
        url: '/api/v1/recurrences/preview',
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(status);
    }
  });
});

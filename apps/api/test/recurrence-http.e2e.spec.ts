import {
  ChangeRecurrenceRuleLifecycleUseCase,
  CreateRecurrenceRuleUseCase,
  GetRecurrenceRuleUseCase,
  InvalidRecurrenceReferenceError,
  ListRecurrenceRulesUseCase,
  PauseRecurrenceRuleUseCase,
  RecurrenceRuleNotFoundError,
  RecurrenceRuleVersionConflictError,
  ResolveAuthenticatedActorUseCase,
  ResumeRecurrenceRuleUseCase,
  ReviseRecurrenceRuleUseCase,
  type RecurrenceRuleView,
} from '@seshat/application';
import {
  CivilDate,
  Currency,
  InvalidRecurrenceRuleError,
  Money,
  RecurrenceRule,
  RecurrenceRuleLifecycleError,
} from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const actorId = 'actor-r1';
const ruleId = '1d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const key = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const auth = { authorization: 'Bearer actor-r1-token' };

function view(): RecurrenceRuleView {
  const rule = RecurrenceRule.create({
    createdAt: new Date('2026-11-30T12:00:00Z'),
    id: ruleId,
    ownerId: actorId,
    startOn: CivilDate.parse('2027-01-31'),
    terms: {
      accountId: null,
      amount: Money.fromDecimal('1500.00', Currency.create('BRL', 2)),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      customUnit: null,
      description: 'Aluguel',
      endOn: null,
      frequency: 'monthly',
      intervalCount: 1,
      kind: 'expense',
      mandatory: true,
      missingDayPolicy: 'last-valid-day',
      occurrenceCount: 3,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
  });
  return {
    nextOccurrences: [
      CivilDate.parse('2027-01-31'),
      CivilDate.parse('2027-02-28'),
      CivilDate.parse('2027-03-31'),
    ],
    rule,
  };
}

const body = {
  amount: '1500.00',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Aluguel',
  frequency: 'monthly',
  kind: 'expense',
  mandatory: true,
  occurrenceCount: 3,
  startOn: '2027-01-31',
};

describe('Recurrence rule HTTP contract (US-059)', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockResolvedValue({ id: actorId }),
  };
  const create = { execute: vi.fn<CreateRecurrenceRuleUseCase['execute']>() };
  const list = { execute: vi.fn<ListRecurrenceRulesUseCase['execute']>() };
  const get = { execute: vi.fn<GetRecurrenceRuleUseCase['execute']>() };
  const revise = { execute: vi.fn<ReviseRecurrenceRuleUseCase['execute']>() };
  const pause = { execute: vi.fn<PauseRecurrenceRuleUseCase['execute']>() };
  const resume = { execute: vi.fn<ResumeRecurrenceRuleUseCase['execute']>() };
  const lifecycle = {
    execute: vi.fn<ChangeRecurrenceRuleLifecycleUseCase['execute']>(),
  };

  beforeEach(async (): Promise<void> => {
    for (const mock of [create, get, revise, pause, resume, lifecycle]) {
      mock.execute.mockReset().mockResolvedValue(view());
    }
    list.execute.mockReset().mockResolvedValue([view()]);
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(CreateRecurrenceRuleUseCase)
      .useValue(create)
      .overrideProvider(ListRecurrenceRulesUseCase)
      .useValue(list)
      .overrideProvider(GetRecurrenceRuleUseCase)
      .useValue(get)
      .overrideProvider(ReviseRecurrenceRuleUseCase)
      .useValue(revise)
      .overrideProvider(PauseRecurrenceRuleUseCase)
      .useValue(pause)
      .overrideProvider(ResumeRecurrenceRuleUseCase)
      .useValue(resume)
      .overrideProvider(ChangeRecurrenceRuleLifecycleUseCase)
      .useValue(lifecycle)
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
      ['GET', '/api/v1/recurrences'],
      ['POST', '/api/v1/recurrences'],
      ['GET', `/api/v1/recurrences/${ruleId}`],
      ['PATCH', `/api/v1/recurrences/${ruleId}`],
      ['POST', `/api/v1/recurrences/${ruleId}/pause`],
    ] as const) {
      const response = await application.inject({ method, url });
      expect(response.statusCode).toBe(401);
    }
    expect(create.execute).not.toHaveBeenCalled();
  });

  it('registers a rule with an idempotency key and money as a decimal string', async () => {
    const response = await application.inject({
      headers: { ...auth, 'idempotency-key': key },
      method: 'POST',
      payload: body,
      url: '/api/v1/recurrences',
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      current: {
        amount: '1500.00',
        currencyCode: 'BRL',
        effectiveFrom: '2027-01-31',
        frequency: 'monthly',
        missingDayPolicy: 'last-valid-day',
        number: 1,
        occurrenceCount: 3,
        status: 'active',
      },
      currentVersion: 1,
      endedOn: null,
      id: ruleId,
      lifecycle: 'active',
      nextOccurrences: ['2027-01-31', '2027-02-28', '2027-03-31'],
      startOn: '2027-01-31',
      timeZone: 'America/Sao_Paulo',
      version: 1,
    });
    expect(create.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId,
        amount: '1500.00',
        idempotencyKey: key,
      }),
    );
  });

  it('rejects a missing key, a numeric amount and unknown fields with 400', async () => {
    const missingKey = await application.inject({
      headers: auth,
      method: 'POST',
      payload: body,
      url: '/api/v1/recurrences',
    });
    expect(missingKey.statusCode).toBe(400);
    for (const payload of [
      { ...body, amount: 1500 },
      { ...body, autoPay: true },
    ]) {
      const response = await application.inject({
        headers: { ...auth, 'idempotency-key': key },
        method: 'POST',
        payload,
        url: '/api/v1/recurrences',
      });
      expect(response.statusCode).toBe(400);
    }
    expect(create.execute).not.toHaveBeenCalled();
  });

  it('forwards a registered counterparty', async () => {
    const counterpartyId = '3d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
    const response = await application.inject({
      headers: { ...auth, 'idempotency-key': key },
      method: 'POST',
      payload: { ...body, counterpartyId },
      url: '/api/v1/recurrences',
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      current: { counterpartyId: null, counterpartyName: null },
    });
    expect(create.execute).toHaveBeenCalledWith(
      expect.objectContaining({ counterpartyId }),
    );
  });

  it('answers 422 for impossible combinations and unavailable references', async () => {
    create.execute.mockRejectedValueOnce(
      new InvalidRecurrenceRuleError('end and count'),
    );
    const impossible = await application.inject({
      headers: { ...auth, 'idempotency-key': key },
      method: 'POST',
      payload: { ...body, endOn: '2027-12-31' },
      url: '/api/v1/recurrences',
    });
    expect(impossible.statusCode).toBe(422);
    expect(impossible.json()).toMatchObject({
      error: { code: 'UNPROCESSABLE_REQUEST' },
    });
    create.execute.mockRejectedValueOnce(
      new InvalidRecurrenceReferenceError('account'),
    );
    const foreign = await application.inject({
      headers: { ...auth, 'idempotency-key': key },
      method: 'POST',
      payload: { ...body, accountId: '2d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a' },
      url: '/api/v1/recurrences',
    });
    expect(foreign.statusCode).toBe(422);
  });

  it('lists active and ended by default, filters by lifecycle and reads owned rules', async () => {
    const listed = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/recurrences',
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(1);
    expect(list.execute).toHaveBeenLastCalledWith(actorId, undefined);
    const trashed = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/recurrences?lifecycle=trashed',
    });
    expect(trashed.statusCode).toBe(200);
    expect(list.execute).toHaveBeenLastCalledWith(actorId, 'trashed');
    const unknown = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/recurrences?lifecycle=archived',
    });
    expect(unknown.statusCode).toBe(400);
    get.execute.mockRejectedValueOnce(new RecurrenceRuleNotFoundError());
    const foreign = await application.inject({
      headers: auth,
      method: 'GET',
      url: `/api/v1/recurrences/${ruleId}`,
    });
    expect(foreign.statusCode).toBe(404);
    expect(get.execute).toHaveBeenCalledWith({ actorId, ruleId });
    const badId = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/recurrences/not-a-uuid',
    });
    expect(badId.statusCode).toBe(400);
  });

  it('revises with If-Match: 428 without it, 409 when stale, 400 on unknown fields', async () => {
    const payload = { amount: '1700.00', effectiveFrom: '2027-03-01' };
    const missing = await application.inject({
      headers: auth,
      method: 'PATCH',
      payload,
      url: `/api/v1/recurrences/${ruleId}`,
    });
    expect(missing.statusCode).toBe(428);
    expect(missing.json()).toMatchObject({
      error: { code: 'PRECONDITION_REQUIRED' },
    });
    const ok = await application.inject({
      headers: { ...auth, 'if-match': '"1"' },
      method: 'PATCH',
      payload,
      url: `/api/v1/recurrences/${ruleId}`,
    });
    expect(ok.statusCode).toBe(200);
    expect(revise.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId,
        amount: '1700.00',
        effectiveFrom: '2027-03-01',
        expectedVersion: 1,
        ruleId,
      }),
    );
    revise.execute.mockRejectedValueOnce(
      new RecurrenceRuleVersionConflictError(),
    );
    const stale = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'PATCH',
      payload,
      url: `/api/v1/recurrences/${ruleId}`,
    });
    expect(stale.statusCode).toBe(409);
    revise.execute.mockRejectedValueOnce(
      new InvalidRecurrenceRuleError(
        'Para mudar a frequência, encerre a regra e crie outra.',
      ),
    );
    const frequency = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'PATCH',
      payload: { effectiveFrom: '2027-03-01', frequency: 'weekly' },
      url: `/api/v1/recurrences/${ruleId}`,
    });
    expect(frequency.statusCode).toBe(422);
    for (const [ifMatch, patch] of [
      ['abc', payload],
      ['1', { amount: '1700.00' }],
      ['1', { ...payload, startOn: '2027-01-01' }],
    ] as const) {
      const response = await application.inject({
        headers: { ...auth, 'if-match': ifMatch },
        method: 'PATCH',
        payload: patch,
        url: `/api/v1/recurrences/${ruleId}`,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('pauses and resumes from a date with a required If-Match', async () => {
    for (const action of ['pause', 'resume'] as const) {
      const missing = await application.inject({
        headers: auth,
        method: 'POST',
        payload: { from: '2027-02-01' },
        url: `/api/v1/recurrences/${ruleId}/${action}`,
      });
      expect(missing.statusCode).toBe(428);
    }
    expect(pause.execute).not.toHaveBeenCalled();
    const paused = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { from: '2027-02-01' },
      url: `/api/v1/recurrences/${ruleId}/pause`,
    });
    expect(paused.statusCode).toBe(200);
    expect(pause.execute).toHaveBeenCalledWith({
      actorId,
      expectedVersion: 1,
      from: '2027-02-01',
      ruleId,
    });
    const resumed = await application.inject({
      headers: { ...auth, 'if-match': '2' },
      method: 'POST',
      payload: { from: '2027-04-01' },
      url: `/api/v1/recurrences/${ruleId}/resume`,
    });
    expect(resumed.statusCode).toBe(200);
    expect(resume.execute).toHaveBeenCalledWith(
      expect.objectContaining({ expectedVersion: 2, from: '2027-04-01' }),
    );
    pause.execute.mockRejectedValueOnce(
      new RecurrenceRuleVersionConflictError(),
    );
    const stale = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { from: '2027-02-01' },
      url: `/api/v1/recurrences/${ruleId}/pause`,
    });
    expect(stale.statusCode).toBe(409);
    pause.execute.mockRejectedValueOnce(
      new RecurrenceRuleLifecycleError('already paused'),
    );
    const twice = await application.inject({
      headers: { ...auth, 'if-match': '3' },
      method: 'POST',
      payload: { from: '2027-02-01' },
      url: `/api/v1/recurrences/${ruleId}/pause`,
    });
    expect(twice.statusCode).toBe(422);
    pause.execute.mockRejectedValueOnce(
      new InvalidRecurrenceRuleError('before today'),
    );
    const past = await application.inject({
      headers: { ...auth, 'if-match': '3' },
      method: 'POST',
      payload: { from: '2026-01-01' },
      url: `/api/v1/recurrences/${ruleId}/pause`,
    });
    expect(past.statusCode).toBe(422);
    const extra = await application.inject({
      headers: { ...auth, 'if-match': '3' },
      method: 'POST',
      payload: { from: '2027-02-01', until: '2027-03-01' },
      url: `/api/v1/recurrences/${ruleId}/pause`,
    });
    expect(extra.statusCode).toBe(400);
  });

  it('ends, trashes and restores with a required If-Match; a foreign rule is 404', async () => {
    const missing = await application.inject({
      headers: auth,
      method: 'POST',
      payload: { action: 'end' },
      url: `/api/v1/recurrences/${ruleId}/lifecycle`,
    });
    expect(missing.statusCode).toBe(428);
    let version = 1;
    for (const action of ['end', 'trash', 'restore'] as const) {
      const response = await application.inject({
        headers: { ...auth, 'if-match': String(version) },
        method: 'POST',
        payload: { action },
        url: `/api/v1/recurrences/${ruleId}/lifecycle`,
      });
      expect(response.statusCode).toBe(200);
      expect(lifecycle.execute).toHaveBeenLastCalledWith({
        action,
        actorId,
        expectedVersion: version,
        ruleId,
      });
      version += 1;
    }
    lifecycle.execute.mockRejectedValueOnce(
      new RecurrenceRuleVersionConflictError(),
    );
    const stale = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { action: 'end' },
      url: `/api/v1/recurrences/${ruleId}/lifecycle`,
    });
    expect(stale.statusCode).toBe(409);
    lifecycle.execute.mockRejectedValueOnce(new RecurrenceRuleNotFoundError());
    const foreign = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { action: 'end' },
      url: `/api/v1/recurrences/${ruleId}/lifecycle`,
    });
    expect(foreign.statusCode).toBe(404);
    const unknown = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { action: 'execute' },
      url: `/api/v1/recurrences/${ruleId}/lifecycle`,
    });
    expect(unknown.statusCode).toBe(400);
  });
});

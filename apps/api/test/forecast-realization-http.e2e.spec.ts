import {
  ConfirmForecastOccurrenceUseCase,
  EventForecastSource,
  ForecastCalendar,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ForecastRealizationVersionConflictError,
  GetForecastOccurrenceUseCase,
  IdempotencyConflictError,
  ListForecastOccurrencesUseCase,
  ResolveAuthenticatedActorUseCase,
  UndoForecastOccurrenceRealizationUseCase,
  type ForecastOccurrenceResolutionRepository,
  type ForecastRealizationWrite,
  type ForecastReferenceSources,
  type ForecastUndoWrite,
  type IdempotencyRequest,
} from '@seshat/application';
import {
  Account,
  AccountType,
  CivilDate,
  Currency,
  encodeEventOccurrenceId,
  ForecastEvent,
  Money,
  resolutionKeyOfOccurrenceId,
  type ForecastOccurrenceResolution,
  type Transaction,
} from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const ownerId = 'actor-r1';
const otherId = 'actor-r2';
const auth = { authorization: 'Bearer actor-r1-token' };
const otherAuth = { authorization: 'Bearer actor-r2-token' };
const accountId = '0b1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const eventId = '0c1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const occurrenceId = encodeEventOccurrenceId(eventId);
const url = `/api/v1/forecast-occurrences/${occurrenceId}`;
const keys = [
  '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '2a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '3a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '4a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
] as const;
const brl = Currency.create('BRL', 2);
// 2026-12-01 12:00 in São Paulo.
const now = new Date('2026-12-01T15:00:00.000Z');

/** Memory resolutions with the same contract as the PostgreSQL adapter. */
class MemoryResolutions implements ForecastOccurrenceResolutionRepository {
  public readonly transactions: Transaction[] = [];
  private readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();
  private readonly active = new Map<string, ForecastOccurrenceResolution>();
  private readonly entries = new Map<string, Transaction>();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    const stored = this.responses.get(`${request.ownerId}:${request.key}`);
    if (stored === undefined) return Promise.resolve(null);
    if (stored.payload !== JSON.stringify(request.payload)) {
      return Promise.reject(new IdempotencyConflictError());
    }
    return Promise.resolve(stored.response);
  }

  public findActiveForOccurrence(
    id: string,
    owner: string,
  ): Promise<ForecastOccurrenceResolution | null> {
    const found = this.active.get(resolutionKeyOfOccurrenceId(id));
    return Promise.resolve(found?.isOwnedBy(owner) === true ? found : null);
  }

  public listActiveOccurrenceIds(): Promise<ReadonlySet<string>> {
    return Promise.resolve(new Set(this.active.keys()));
  }

  public listActiveEventRealizations(): Promise<ReadonlyMap<string, string>> {
    return Promise.resolve(new Map());
  }

  public confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string> {
    const key = `${request.ownerId}:${request.key}`;
    const replayed = this.responses.get(key);
    if (replayed !== undefined) return Promise.resolve(replayed.response);
    if (
      this.active.has(
        resolutionKeyOfOccurrenceId(write.resolution.occurrenceId),
      )
    ) {
      return Promise.reject(new ForecastOccurrenceAlreadyResolvedError());
    }
    this.active.set(
      resolutionKeyOfOccurrenceId(write.resolution.occurrenceId),
      write.resolution,
    );
    this.entries.set(write.transaction.id, write.transaction);
    this.transactions.push(write.transaction);
    this.responses.set(key, {
      payload: JSON.stringify(request.payload),
      response,
    });
    return Promise.resolve(response);
  }

  public undoAtomically(
    id: string,
    owner: string,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      transaction: Transaction,
    ) => ForecastUndoWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const resolution = this.active.get(resolutionKeyOfOccurrenceId(id));
    if (resolution?.isOwnedBy(owner) !== true) return Promise.resolve(null);
    if (resolution.version !== expectedVersion) {
      return Promise.reject(new ForecastRealizationVersionConflictError());
    }
    const entry = this.entries.get(resolution.transactionId ?? '');
    if (entry === undefined) return Promise.resolve(null);
    const write = build(resolution, entry);
    this.active.delete(resolutionKeyOfOccurrenceId(id));
    return Promise.resolve(write.resolution);
  }
}

function storedEvent(): ForecastEvent {
  return ForecastEvent.create({
    createdAt: now,
    due: { at: null, on: CivilDate.parse('2026-12-05') },
    id: eventId,
    ownerId,
    terms: {
      accountId,
      amount: Money.fromDecimal('300.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      description: 'Freela',
      kind: 'income',
      mandatory: true,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
    today: CivilDate.parse('2026-12-01'),
  });
}

const account = Account.create({
  color: null,
  createdAt: new Date('2026-01-01T12:00:00.000Z'),
  description: null,
  icon: null,
  id: accountId,
  initialBalance: Money.fromDecimal('0', brl),
  institution: null,
  name: 'Conta corrente',
  ownerId,
  type: AccountType.create('checking-account'),
});

const references: ForecastReferenceSources = {
  accounts: {
    findByIdForOwner: (id: string, owner: string) =>
      Promise.resolve(id === accountId && owner === ownerId ? account : null),
  },
  categories: { findByIdForOwner: () => Promise.resolve(null) },
  costCenters: { findByIdForOwner: () => Promise.resolve(null) },
  counterparties: { findByIdForOwner: () => Promise.resolve(null) },
};

const body = { accountId, amount: '310.00', occurredOn: '2026-12-01' };

type DetailBody = Readonly<{
  id: string;
  state: string;
  amount: string;
  kind: string;
  realization: Readonly<{
    resolutionId: string;
    transactionId: string;
    version: number;
  }> | null;
}>;

describe('Forecast occurrence realization HTTP contract (US-062)', () => {
  let application: NestFastifyApplication;
  let resolutions: MemoryResolutions;
  const clock = { now: (): Date => new Date(now.getTime()) };
  let sequence = 0;
  const identifiers = {
    generate: (): string =>
      `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`,
  };

  beforeEach(async (): Promise<void> => {
    resolutions = new MemoryResolutions();
    const event = storedEvent();
    const events = {
      findByIdForOwner: (id: string, owner: string) =>
        Promise.resolve(id === eventId && owner === ownerId ? event : null),
    };
    const locator = new ForecastOccurrenceLocator(
      { findByIdForOwner: () => Promise.resolve(null) },
      events,
    );
    const calendar = new ForecastCalendar(
      { findById: () => Promise.resolve(null) },
      clock,
    );
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue({
        execute: (token: string): Promise<{ id: string }> =>
          Promise.resolve({
            id: token === 'actor-r2-token' ? otherId : ownerId,
          }),
      })
      .overrideProvider(GetForecastOccurrenceUseCase)
      .useValue(new GetForecastOccurrenceUseCase(locator, resolutions))
      .overrideProvider(ConfirmForecastOccurrenceUseCase)
      .useValue(
        new ConfirmForecastOccurrenceUseCase(
          locator,
          resolutions,
          references,
          calendar,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(UndoForecastOccurrenceRealizationUseCase)
      .useValue(
        new UndoForecastOccurrenceRealizationUseCase(
          resolutions,
          clock,
          identifiers,
          locator,
        ),
      )
      .overrideProvider(ListForecastOccurrencesUseCase)
      .useValue(
        new ListForecastOccurrencesUseCase(
          [
            new EventForecastSource({
              listForProjection: () => Promise.resolve([event]),
            }),
          ],
          calendar,
          resolutions,
        ),
      )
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

  function confirm(
    payload: Record<string, unknown> = body,
    key: string = keys[0],
    headers: Record<string, string> = auth,
  ): ReturnType<NestFastifyApplication['inject']> {
    return application.inject({
      headers: { ...headers, 'idempotency-key': key },
      method: 'POST',
      payload,
      url: `${url}/realization`,
    });
  }

  it('prefills a projected occurrence and records it once, replaying the original 201', async () => {
    const read = await application.inject({ headers: auth, url });
    expect(read.statusCode).toBe(200);
    expect(read.json<DetailBody>()).toMatchObject({
      amount: '300.00',
      id: occurrenceId,
      kind: 'income',
      realization: null,
      state: 'projected',
    });

    const first = await confirm();
    expect(first.statusCode).toBe(201);
    const created = first.json<DetailBody>();
    expect(created.state).toBe('confirmed');
    // The projected amount is kept for audit; the entry has 310,00.
    expect(created.amount).toBe('300.00');
    expect(created.realization?.version).toBe(1);
    expect(resolutions.transactions).toHaveLength(1);
    expect(resolutions.transactions[0]?.amount.toDecimal()).toBe('310.00');

    // Lost response: the same key and body return the same record.
    const replay = await confirm();
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(created);
    expect(resolutions.transactions).toHaveLength(1);

    // The confirmed occurrence leaves the projection.
    const projection = await application.inject({
      headers: auth,
      url: '/api/v1/forecast/occurrences',
    });
    expect(
      projection.json<{ occurrences: unknown[] }>().occurrences,
    ).toHaveLength(0);
  });

  it('answers 409 for a divergent payload on the same key and for another key', async () => {
    expect((await confirm()).statusCode).toBe(201);
    const divergent = await confirm({ ...body, amount: '1.00' });
    expect(divergent.statusCode).toBe(409);
    const other = await confirm(body, keys[1]);
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_ALREADY_RESOLVED' },
    });
    expect(resolutions.transactions).toHaveLength(1);
  });

  it('lets only one of five concurrent confirmations write', async () => {
    const responses = await Promise.all(keys.map((key) => confirm(body, key)));
    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);
    expect(resolutions.transactions).toHaveLength(1);
  });

  it('hides the occurrence of another holder (404) and refuses a future date (422)', async () => {
    expect(
      (await application.inject({ headers: otherAuth, url })).statusCode,
    ).toBe(404);
    const foreign = await confirm(body, keys[0], otherAuth);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_NOT_FOUND' },
    });
    const future = await confirm({ ...body, occurredOn: '2026-12-02' });
    expect(future.statusCode).toBe(422);
    expect(future.json()).toMatchObject({
      error: { code: 'FORECAST_REALIZATION_FUTURE_DATE' },
    });
    expect(resolutions.transactions).toHaveLength(0);
  });

  it('validates the request: key, id, body and account', async () => {
    const noKey = await application.inject({
      headers: auth,
      method: 'POST',
      payload: body,
      url: `${url}/realization`,
    });
    expect(noKey.statusCode).toBe(400);
    const badId = await application.inject({
      headers: auth,
      url: '/api/v1/forecast-occurrences/x.1',
    });
    expect(badId.statusCode).toBe(400);
    expect(
      (await confirm({ amount: '1.00', occurredOn: '2026-12-01' })).statusCode,
    ).toBe(400);
    const account = await confirm({
      ...body,
      accountId: '9a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    });
    expect(account.statusCode).toBe(422);
    expect(account.json()).toMatchObject({
      error: { code: 'FORECAST_REALIZATION_REFERENCE_UNAVAILABLE' },
    });
  });

  it('undoes with If-Match: 428 without it, 409 when stale, then projected again', async () => {
    const created = (await confirm()).json<DetailBody>();
    const del = (
      headers: Record<string, string>,
    ): ReturnType<NestFastifyApplication['inject']> =>
      application.inject({
        headers: { ...auth, ...headers },
        method: 'DELETE',
        url: `${url}/realization`,
      });
    expect((await del({})).statusCode).toBe(428);
    expect((await del({ 'if-match': '"2"' })).statusCode).toBe(409);
    const undone = await del({
      'if-match': `"${String(created.realization?.version)}"`,
    });
    expect(undone.statusCode).toBe(200);
    expect(undone.json()).toMatchObject({
      realization: null,
      state: 'projected',
    });
    expect(resolutions.transactions[0]?.toSnapshot().lifecycle).toBe('trashed');
    const again = await del({ 'if-match': '"2"' });
    expect(again.statusCode).toBe(404);
    expect(again.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_NOT_REALIZED' },
    });
    expect(
      (await application.inject({ headers: auth, url })).json<DetailBody>()
        .state,
    ).toBe('projected');
  });
});

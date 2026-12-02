import {
  ConfirmForecastOccurrenceUseCase,
  DiscardForecastOccurrenceUseCase,
  ForecastCalendar,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ForecastRealizationVersionConflictError,
  GetForecastOccurrenceUseCase,
  IdempotencyConflictError,
  ListForecastOccurrencesUseCase,
  ListOverdueForecastOccurrencesUseCase,
  RecurrenceForecastSource,
  ReopenForecastOccurrenceUseCase,
  RescheduledOccurrenceSource,
  RescheduleForecastOccurrenceUseCase,
  ResolveAuthenticatedActorUseCase,
  UndoForecastOccurrenceRealizationUseCase,
  type ForecastDecisionWrite,
  type ForecastOccurrenceDecision,
  type ForecastOccurrenceDecisionRepository,
  type ForecastOccurrenceResolutionRepository,
  type ForecastRealizationWrite,
  type ForecastReferenceSources,
  type ForecastReopenWrite,
  type IdempotencyRequest,
  type RescheduledOccurrenceRef,
} from '@seshat/application';
import {
  Account,
  AccountType,
  CivilDate,
  Currency,
  decodeOccurrenceId,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  Money,
  RecurrenceRule,
  resolutionKeyOfOccurrenceId,
  type ForecastOccurrenceResolution,
  type ForecastWindow,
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

const ownerId = 'actor-d1';
const otherId = 'actor-d2';
const auth = { authorization: 'Bearer actor-d1-token' };
const otherAuth = { authorization: 'Bearer actor-d2-token' };
const accountId = '0b1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e';
const ruleId = '3d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const optionalRuleId = '4d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const brl = Currency.create('BRL', 2);
// 2026-11-30 12:00 in São Paulo.
const now = new Date('2026-11-30T15:00:00.000Z');

const occurrenceOf = (date: string, rule = ruleId): string =>
  encodeRecurrenceOccurrenceId(rule, 1, CivilDate.parse(date));
/** An obligation overdue since September, before the horizon. */
const overdue = occurrenceOf('2026-09-10');

function rule(
  id: string,
  startOn: string,
  frequency: 'monthly' | 'daily',
  mandatory: boolean,
): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    id,
    ownerId,
    startOn: CivilDate.parse(startOn),
    terms: {
      accountId,
      amount: Money.fromDecimal('120.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      customUnit: null,
      description: mandatory ? 'Internet' : 'Cinema',
      endOn: null,
      frequency,
      intervalCount: 1,
      kind: 'expense',
      mandatory,
      missingDayPolicy: 'last-valid-day',
      occurrenceCount: null,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
  });
}

/** Monthly obligation on day 10 since 2026-01-10: 11 overdue dates. */
const obligation = rule(ruleId, '2026-01-10', 'monthly', true);
/** Daily optional since 2026-11-25: 25, 26 and 27 are archived at read. */
const optional = rule(optionalRuleId, '2026-11-25', 'daily', false);
const rules = [obligation, optional];

/** Memory resolutions with the contract of the PostgreSQL adapter. */
class MemoryStore
  implements
    ForecastOccurrenceResolutionRepository,
    ForecastOccurrenceDecisionRepository
{
  public readonly transactions: Transaction[] = [];
  private readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();
  private readonly active = new Map<string, ForecastOccurrenceResolution>();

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

  public listActiveReschedules(
    owner: string,
    window: ForecastWindow,
  ): Promise<readonly RescheduledOccurrenceRef[]> {
    const refs: RescheduledOccurrenceRef[] = [];
    for (const resolution of this.active.values()) {
      const on = resolution.rescheduledOn;
      if (on === null || !resolution.isOwnedBy(owner)) continue;
      if (on.compare(window.from) < 0) continue;
      if (on.compare(window.toExclusive) >= 0) continue;
      const parts = decodeOccurrenceId(resolution.occurrenceId);
      if (parts.source !== 'recurrence') continue;
      refs.push({
        rescheduledOn: on,
        ruleId: parts.ruleId,
        scheduledOn: parts.scheduledOn,
      });
    }
    return Promise.resolve(refs);
  }

  public confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string> {
    return this.write(
      request,
      write.resolution,
      write.supersedes ?? null,
      response,
      () => {
        this.transactions.push(write.transaction);
      },
    );
  }

  public decideAtomically(
    request: IdempotencyRequest,
    write: ForecastDecisionWrite,
    response: string,
  ): Promise<string> {
    return this.write(
      request,
      write.resolution,
      write.supersedes,
      response,
      () => undefined,
    );
  }

  /** Undo of a realization is covered by forecast-realization-http. */
  public undoAtomically(): Promise<ForecastOccurrenceResolution | null> {
    return Promise.resolve(null);
  }

  public reopenAtomically(
    id: string,
    owner: string,
    state: ForecastOccurrenceDecision,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      replaced: ForecastOccurrenceResolution | null,
    ) => ForecastReopenWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const key = resolutionKeyOfOccurrenceId(id);
    const resolution = this.active.get(key);
    if (
      resolution?.isOwnedBy(owner) !== true ||
      resolution.resolutionState !== state
    ) {
      return Promise.resolve(null);
    }
    if (resolution.version !== expectedVersion) {
      return Promise.reject(new ForecastRealizationVersionConflictError());
    }
    const write = build(resolution, null);
    if (write.reactivated === null) this.active.delete(key);
    else this.active.set(key, write.reactivated);
    return Promise.resolve(write.resolution);
  }

  private write(
    request: IdempotencyRequest,
    resolution: ForecastOccurrenceResolution,
    supersedes: ForecastOccurrenceResolution | null,
    response: string,
    apply: () => void,
  ): Promise<string> {
    const idempotency = `${request.ownerId}:${request.key}`;
    const replayed = this.responses.get(idempotency);
    if (replayed !== undefined) return Promise.resolve(replayed.response);
    const key = resolutionKeyOfOccurrenceId(resolution.occurrenceId);
    const current = this.active.get(key);
    if (current !== undefined && current.id !== supersedes?.id) {
      return Promise.reject(new ForecastOccurrenceAlreadyResolvedError());
    }
    this.active.set(key, resolution);
    apply();
    this.responses.set(idempotency, {
      payload: JSON.stringify(request.payload),
      response,
    });
    return Promise.resolve(response);
  }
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

type DetailBody = Readonly<{
  id: string;
  state: string;
  scheduledOn: string;
  rescheduledFrom: string | null;
  decision: Readonly<{
    state: string;
    rescheduledOn: string | null;
    version: number;
  }> | null;
  realization: Readonly<{ version: number }> | null;
}>;

type PageBody = Readonly<{
  items: readonly Readonly<{
    id: string;
    scheduledOn: string;
    status: string;
    mandatory: boolean;
    rescheduledFrom: string | null;
  }>[];
  nextCursor: string | null;
}>;

describe('Forecast occurrence discard, reschedule and overdue lists HTTP contract (US-063)', () => {
  let application: NestFastifyApplication;
  let store: MemoryStore;
  const clock = { now: (): Date => new Date(now.getTime()) };
  let sequence = 0;
  let keySequence = 0;
  const identifiers = {
    generate: (): string =>
      `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`,
  };
  const nextKey = (): string =>
    `5a1b2c3d-4e5f-4a6b-8c7d-${String((keySequence += 1)).padStart(12, '0')}`;

  beforeEach(async (): Promise<void> => {
    store = new MemoryStore();
    const ruleRepository = {
      findByIdForOwner: (id: string, owner: string) =>
        Promise.resolve(
          rules.find((item) => item.id === id && item.ownerId === owner) ??
            null,
        ),
      listForProjection: (owner: string) =>
        Promise.resolve(rules.filter((item) => item.ownerId === owner)),
    };
    const locator = new ForecastOccurrenceLocator(ruleRepository, {
      findByIdForOwner: () => Promise.resolve(null),
    });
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
            id: token === 'actor-d2-token' ? otherId : ownerId,
          }),
      })
      .overrideProvider(GetForecastOccurrenceUseCase)
      .useValue(new GetForecastOccurrenceUseCase(locator, store))
      .overrideProvider(ConfirmForecastOccurrenceUseCase)
      .useValue(
        new ConfirmForecastOccurrenceUseCase(
          locator,
          store,
          references,
          calendar,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(UndoForecastOccurrenceRealizationUseCase)
      .useValue(
        new UndoForecastOccurrenceRealizationUseCase(
          store,
          clock,
          identifiers,
          locator,
        ),
      )
      .overrideProvider(DiscardForecastOccurrenceUseCase)
      .useValue(
        new DiscardForecastOccurrenceUseCase(
          locator,
          store,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(RescheduleForecastOccurrenceUseCase)
      .useValue(
        new RescheduleForecastOccurrenceUseCase(
          locator,
          store,
          calendar,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(ReopenForecastOccurrenceUseCase)
      .useValue(
        new ReopenForecastOccurrenceUseCase(store, clock, identifiers, locator),
      )
      .overrideProvider(ListForecastOccurrencesUseCase)
      .useValue(
        new ListForecastOccurrencesUseCase(
          [new RecurrenceForecastSource(ruleRepository)],
          calendar,
          store,
          new RescheduledOccurrenceSource(store, ruleRepository),
        ),
      )
      .overrideProvider(ListOverdueForecastOccurrencesUseCase)
      .useValue(
        new ListOverdueForecastOccurrencesUseCase(
          ruleRepository,
          store,
          { listOverdueCandidates: () => Promise.resolve([]) },
          clock,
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

  function discard(
    occurrenceId: string,
    headers: Record<string, string> = auth,
    key: string | null = nextKey(),
  ): ReturnType<NestFastifyApplication['inject']> {
    return application.inject({
      headers: key === null ? headers : { ...headers, 'idempotency-key': key },
      method: 'POST',
      url: `/api/v1/forecast-occurrences/${occurrenceId}/discard`,
    });
  }

  function reschedule(
    occurrenceId: string,
    on: string,
    headers: Record<string, string> = auth,
  ): ReturnType<NestFastifyApplication['inject']> {
    return application.inject({
      headers: { ...headers, 'idempotency-key': nextKey() },
      method: 'POST',
      payload: { on },
      url: `/api/v1/forecast-occurrences/${occurrenceId}/reschedule`,
    });
  }

  async function page(
    list: 'pending' | 'archived',
    query = '',
  ): Promise<PageBody> {
    const response = await application.inject({
      headers: auth,
      url: `/api/v1/forecast/occurrences/${list}${query}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json<PageBody>();
  }

  async function allPending(): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const body = await page(
        'pending',
        `?limit=5${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
      );
      expect(body.items.length).toBeLessThanOrEqual(5);
      seen.push(...body.items.map((item) => `${item.scheduledOn} ${item.id}`));
      cursor = body.nextCursor;
    } while (cursor !== null);
    return seen;
  }

  async function projected(): Promise<string[]> {
    const response = await application.inject({
      headers: auth,
      url: '/api/v1/forecast/occurrences',
    });
    expect(response.statusCode).toBe(200);
    return response
      .json<{ occurrences: { id: string; scheduledOn: string }[] }>()
      .occurrences.map((item) => `${item.scheduledOn} ${item.id}`);
  }

  it('lists overdue obligations since the rule start in pages, with status overdue', async () => {
    const seen = await allPending();
    // 11 obligations (2026-01-10 … 2026-11-10) and the optional dates of
    // 2026-11-28 and 2026-11-29, still within 48 h of their due instant.
    expect(seen).toHaveLength(13);
    expect(seen[0]).toBe(`2026-01-10 ${occurrenceOf('2026-01-10')}`);
    expect(new Set(seen).size).toBe(13);
    const first = await page('pending', '?limit=5');
    expect(first.items.every((item) => item.status === 'overdue')).toBe(true);

    const archived = await page('archived');
    expect(archived.items.map((item) => item.scheduledOn)).toEqual([
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
    ]);
    expect(archived.items.every((item) => item.status === 'expired')).toBe(
      true,
    );
    expect(archived.nextCursor).toBeNull();
  });

  it('refuses a malformed cursor or limit with 400', async () => {
    for (const query of [
      '?cursor=nope',
      '?limit=0',
      '?limit=101',
      '?x=1',
      // Well-formed but never issued: after every overdue date, an
      // impossible date, or a tampered occurrence id.
      '?cursor=2099-01-01~',
      '?cursor=2026-02-30~',
      `?cursor=2026-01-10~r.${'0'.repeat(8)}.1.2026-01-10`,
    ]) {
      const response = await application.inject({
        headers: auth,
        url: `/api/v1/forecast/occurrences/pending${query}`,
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('discards an overdue obligation: 200, no transaction, leaves the pending list; undo with If-Match', async () => {
    const response = await discard(overdue);
    expect(response.statusCode).toBe(200);
    const body = response.json<DetailBody>();
    expect(body).toMatchObject({
      decision: { rescheduledOn: null, state: 'discarded', version: 1 },
      id: overdue,
      realization: null,
      state: 'discarded',
    });
    expect(store.transactions).toHaveLength(0);
    expect(await allPending()).not.toContain(`2026-09-10 ${overdue}`);

    const again = await discard(overdue);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_ALREADY_RESOLVED' },
    });

    const url = `/api/v1/forecast-occurrences/${overdue}/discard`;
    const missing = await application.inject({
      headers: auth,
      method: 'DELETE',
      url,
    });
    expect(missing.statusCode).toBe(428);
    const stale = await application.inject({
      headers: { ...auth, 'if-match': '9' },
      method: 'DELETE',
      url,
    });
    expect(stale.statusCode).toBe(409);
    const wrongKind = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'DELETE',
      url: `/api/v1/forecast-occurrences/${overdue}/reschedule`,
    });
    expect(wrongKind.statusCode).toBe(404);
    expect(wrongKind.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_NOT_RESCHEDULED' },
    });
    const undone = await application.inject({
      headers: { ...auth, 'if-match': '"1"' },
      method: 'DELETE',
      url,
    });
    expect(undone.statusCode).toBe(200);
    expect(undone.json<DetailBody>()).toMatchObject({
      decision: null,
      scheduledOn: '2026-09-10',
      state: 'projected',
    });
    expect(await allPending()).toContain(`2026-09-10 ${overdue}`);
  });

  it('reschedules an overdue obligation into the projection with the same id, then records it once', async () => {
    const response = await reschedule(overdue, '2026-12-20');
    expect(response.statusCode).toBe(200);
    expect(response.json<DetailBody>()).toMatchObject({
      decision: { rescheduledOn: '2026-12-20', state: 'rescheduled' },
      id: overdue,
      rescheduledFrom: '2026-09-10',
      scheduledOn: '2026-12-20',
      state: 'rescheduled',
    });
    expect(store.transactions).toHaveLength(0);
    expect(await allPending()).not.toContain(`2026-09-10 ${overdue}`);
    expect(await projected()).toContain(`2026-12-20 ${overdue}`);

    const record = (): ReturnType<NestFastifyApplication['inject']> =>
      application.inject({
        headers: { ...auth, 'idempotency-key': nextKey() },
        method: 'POST',
        payload: { accountId, amount: '120.00', occurredOn: '2026-11-30' },
        url: `/api/v1/forecast-occurrences/${overdue}/realization`,
      });
    const confirmed = await record();
    expect(confirmed.statusCode).toBe(201);
    expect(confirmed.json<DetailBody>()).toMatchObject({
      decision: null,
      scheduledOn: '2026-12-20',
      state: 'confirmed',
    });
    expect((await record()).statusCode).toBe(409);
    expect(store.transactions).toHaveLength(1);
    expect(await projected()).not.toContain(`2026-12-20 ${overdue}`);
  });

  it('replays the same Idempotency-Key and refuses it with another date (409)', async () => {
    const key = nextKey();
    const send = (on: string): ReturnType<NestFastifyApplication['inject']> =>
      application.inject({
        headers: { ...auth, 'idempotency-key': key },
        method: 'POST',
        payload: { on },
        url: `/api/v1/forecast-occurrences/${overdue}/reschedule`,
      });
    const first = await send('2026-12-20');
    expect(first.statusCode).toBe(200);
    const replay = await send('2026-12-20');
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    const other = await send('2026-12-21');
    expect(other.statusCode).toBe(409);
    expect(other.json<DetailBody>()).not.toMatchObject({
      scheduledOn: '2026-12-21',
    });
  });

  it('records a past overdue obligation with the existing realization endpoint', async () => {
    const confirmed = await application.inject({
      headers: { ...auth, 'idempotency-key': nextKey() },
      method: 'POST',
      payload: { accountId, amount: '120.00', occurredOn: '2026-09-12' },
      url: `/api/v1/forecast-occurrences/${overdue}/realization`,
    });
    expect(confirmed.statusCode).toBe(201);
    expect(await allPending()).not.toContain(`2026-09-10 ${overdue}`);
  });

  it('reschedules and discards an archived optional occurrence', async () => {
    const archived = occurrenceOf('2026-11-25', optionalRuleId);
    const moved = await reschedule(archived, '2026-11-30');
    expect(moved.statusCode).toBe(200);
    expect(
      (await page('archived')).items.map((item) => item.scheduledOn),
    ).toEqual(['2026-11-26', '2026-11-27']);
    expect(await projected()).toContain(`2026-11-30 ${archived}`);

    const other = occurrenceOf('2026-11-26', optionalRuleId);
    expect((await discard(other)).statusCode).toBe(200);
    expect(
      (await page('archived')).items.map((item) => item.scheduledOn),
    ).toEqual(['2026-11-27']);
    expect(store.transactions).toHaveLength(0);
  });

  it.each(['2026-11-29', '2027-11-30'])(
    'refuses to reschedule to %s with 422',
    async (on) => {
      const response = await reschedule(overdue, on);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        error: { code: 'FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE' },
      });
    },
  );

  it('answers 404 to another holder, 400 without Idempotency-Key and 422 for an event occurrence', async () => {
    const foreign = await discard(overdue, otherAuth);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_NOT_FOUND' },
    });
    expect(
      (await reschedule(overdue, '2026-12-20', otherAuth)).statusCode,
    ).toBe(404);
    expect((await discard(overdue, auth, null)).statusCode).toBe(400);
    const event = await discard(encodeEventOccurrenceId(ruleId));
    expect(event.statusCode).toBe(422);
    expect(event.json()).toMatchObject({
      error: { code: 'FORECAST_OCCURRENCE_NOT_RECURRENCE' },
    });
    const badBody = await application.inject({
      headers: { ...auth, 'idempotency-key': nextKey() },
      method: 'POST',
      payload: { on: '20/12/2026' },
      url: `/api/v1/forecast-occurrences/${overdue}/reschedule`,
    });
    expect(badBody.statusCode).toBe(400);
    expect(store.transactions).toHaveLength(0);
  });
});

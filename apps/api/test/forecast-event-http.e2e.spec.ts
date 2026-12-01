import {
  ChangeForecastEventLifecycleUseCase,
  CreateForecastEventUseCase,
  EventForecastSource,
  ForecastCalendar,
  ForecastEventVersionConflictError,
  GetForecastEventUseCase,
  ListForecastEventsUseCase,
  ListForecastOccurrencesUseCase,
  parseForecastEventResponse,
  RescheduleForecastEventUseCase,
  ResolveAuthenticatedActorUseCase,
  serializeForecastEventResponse,
  UpdateForecastEventUseCase,
  type ForecastEventRepository,
  type ForecastEventWrite,
  type ForecastReferenceSources,
  type IdempotencyRequest,
} from '@seshat/application';
import type { ForecastEvent, ForecastWindow } from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const ownerId = 'actor-e1';
const otherId = 'actor-e2';
const auth = { authorization: 'Bearer actor-e1-token' };
const otherAuth = { authorization: 'Bearer actor-e2-token' };
const keys = [
  '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '2a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  '3a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
] as const;

/** Real use cases over memory: the HTTP contract end to end (US-061). */
class MemoryEvents implements ForecastEventRepository {
  public readonly responses = new Map<string, string>();
  public readonly events = new Map<string, string>();
  public readonly writes: ForecastEventWrite[] = [];

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return Promise.resolve(
      this.responses.get(`${request.ownerId}:${request.key}`) ?? null,
    );
  }

  public findByIdForOwner(
    id: string,
    owner: string,
  ): Promise<ForecastEvent | null> {
    const stored = this.events.get(id);
    if (stored === undefined) return Promise.resolve(null);
    const event = parseForecastEventResponse(stored);
    return Promise.resolve(event.isOwnedBy(owner) ? event : null);
  }

  public listForOwner(
    owner: string,
    lifecycle: ForecastEvent['lifecycle'],
  ): Promise<readonly ForecastEvent[]> {
    return Promise.resolve(
      this.all().filter(
        (event) => event.isOwnedBy(owner) && event.lifecycle === lifecycle,
      ),
    );
  }

  public listForProjection(
    owner: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly ForecastEvent[]> {
    return Promise.resolve(
      this.all()
        .filter((event) => {
          const due = event.due;
          return (
            event.isOwnedBy(owner) &&
            event.lifecycle === 'active' &&
            due !== null &&
            due.on.compare(window.from) >= 0 &&
            due.on.compare(window.toExclusive) < 0
          );
        })
        .slice(0, limit + 1),
    );
  }

  public insertAtomically(
    request: IdempotencyRequest,
    write: ForecastEventWrite,
    serialize: (event: ForecastEvent) => string,
  ): Promise<string> {
    const response = serialize(write.event);
    this.writes.push(write);
    this.events.set(write.event.id, response);
    this.responses.set(`${request.ownerId}:${request.key}`, response);
    return Promise.resolve(response);
  }

  public async saveAtomically(
    id: string,
    owner: string,
    expectedVersion: number,
    build: (event: ForecastEvent) => ForecastEventWrite,
  ): Promise<ForecastEvent | null> {
    const event = await this.findByIdForOwner(id, owner);
    if (event === null) return null;
    if (event.version !== expectedVersion) {
      throw new ForecastEventVersionConflictError();
    }
    const write = build(event);
    this.writes.push(write);
    this.events.set(id, serializeForecastEventResponse(write.event));
    return write.event;
  }

  private all(): ForecastEvent[] {
    return [...this.events.values()].map(parseForecastEventResponse);
  }
}

const noReferences: ForecastReferenceSources = {
  accounts: { findByIdForOwner: () => Promise.resolve(null) },
  categories: { findByIdForOwner: () => Promise.resolve(null) },
  costCenters: { findByIdForOwner: () => Promise.resolve(null) },
  counterparties: { findByIdForOwner: () => Promise.resolve(null) },
};

const body = {
  amount: '100.00',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Freela',
  dueOn: '2026-12-01',
  kind: 'income',
  mandatory: false,
};

type EventBody = Readonly<{
  id: string;
  occurrenceId: string;
  status: string;
  lifecycle: string;
  version: number;
  dueOn: string | null;
  dueAt: string | null;
  dueInstant: string | null;
}>;

describe('Future event HTTP contract (US-061)', () => {
  let application: NestFastifyApplication;
  let events: MemoryEvents;
  // 2026-11-30 12:00 in São Paulo.
  let now = new Date('2026-11-30T15:00:00.000Z');
  const clock = { now: (): Date => new Date(now.getTime()) };
  let sequence = 0;
  const identifiers = {
    generate: (): string =>
      `00000000-0000-4000-8000-${String((sequence += 1)).padStart(12, '0')}`,
  };
  const resolveActor = {
    execute: (token: string): Promise<{ id: string }> =>
      Promise.resolve({
        id: token === 'actor-e2-token' ? otherId : ownerId,
      }),
  };

  beforeEach(async (): Promise<void> => {
    now = new Date('2026-11-30T15:00:00.000Z');
    events = new MemoryEvents();
    const calendar = new ForecastCalendar(
      { findById: () => Promise.resolve(null) },
      clock,
    );
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(CreateForecastEventUseCase)
      .useValue(
        new CreateForecastEventUseCase(
          events,
          noReferences,
          calendar,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(ListForecastEventsUseCase)
      .useValue(new ListForecastEventsUseCase(events, clock))
      .overrideProvider(GetForecastEventUseCase)
      .useValue(new GetForecastEventUseCase(events, clock))
      .overrideProvider(UpdateForecastEventUseCase)
      .useValue(
        new UpdateForecastEventUseCase(
          events,
          noReferences,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(RescheduleForecastEventUseCase)
      .useValue(
        new RescheduleForecastEventUseCase(
          events,
          calendar,
          clock,
          identifiers,
        ),
      )
      .overrideProvider(ChangeForecastEventLifecycleUseCase)
      .useValue(
        new ChangeForecastEventLifecycleUseCase(events, clock, identifiers),
      )
      .overrideProvider(ListForecastOccurrencesUseCase)
      .useValue(
        new ListForecastOccurrencesUseCase(
          [new EventForecastSource(events)],
          calendar,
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

  async function post(
    payload: Record<string, unknown>,
    key: string = keys[0],
    headers: Record<string, string> = auth,
  ): Promise<{ statusCode: number; json: () => EventBody }> {
    const response = await application.inject({
      headers: { ...headers, 'idempotency-key': key },
      method: 'POST',
      payload,
      url: '/api/v1/forecast-events',
    });
    return {
      json: (): EventBody => response.json<EventBody>(),
      statusCode: response.statusCode,
    };
  }

  it('requires authentication', async () => {
    for (const [method, url] of [
      ['POST', '/api/v1/forecast-events'],
      ['GET', '/api/v1/forecast-events'],
      ['GET', `/api/v1/forecast-events/${keys[0]}`],
      ['PATCH', `/api/v1/forecast-events/${keys[0]}`],
      ['POST', `/api/v1/forecast-events/${keys[0]}/reschedule`],
      ['POST', `/api/v1/forecast-events/${keys[0]}/lifecycle`],
    ] as const) {
      const response = await application.inject({ method, url });
      expect(response.statusCode, url).toBe(401);
    }
    expect(events.writes).toHaveLength(0);
  });

  it('registers an optional income of 100,00 BRL that appears in the projection', async () => {
    const created = await post(body);
    expect(created.statusCode).toBe(201);
    const event = created.json();
    expect(event).toMatchObject({
      amount: '100.00',
      currencyCode: 'BRL',
      dueAt: null,
      dueInstant: '2026-12-02T03:00:00.000Z',
      dueOn: '2026-12-01',
      kind: 'income',
      lifecycle: 'active',
      mandatory: false,
      occurrenceId: `e.${event.id}`,
      status: 'upcoming',
      timeZone: 'America/Sao_Paulo',
      version: 1,
    });
    const replay = await post(body);
    expect(replay.json().id).toBe(event.id);
    expect(events.writes).toHaveLength(1);
    const projection = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/forecast/occurrences?to=2027-01-01',
    });
    expect(projection.statusCode).toBe(200);
    expect(projection.json()).toMatchObject({
      occurrences: [
        {
          amount: '100.00',
          dueAt: null,
          eventId: event.id,
          id: `e.${event.id}`,
          kind: 'income',
          mandatory: false,
          ruleId: null,
          ruleVersion: null,
          scheduledOn: '2026-12-01',
          source: 'event',
        },
      ],
      totals: [{ currencyCode: 'BRL', expense: '0.00', income: '100.00' }],
    });
    const other = await application.inject({
      headers: otherAuth,
      method: 'GET',
      url: '/api/v1/forecast/occurrences?to=2027-01-01',
    });
    expect(other.json<{ occurrences: unknown[] }>().occurrences).toEqual([]);
  });

  it('lists undated events but keeps them out of the dated projection', async () => {
    const undated = (await post({ ...body, dueOn: null })).json();
    expect(undated).toMatchObject({
      dueInstant: null,
      dueOn: null,
      status: 'undated',
    });
    const list = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/forecast-events',
    });
    expect(list.json<EventBody[]>().map((item) => item.id)).toEqual([
      undated.id,
    ]);
    const projection = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/forecast/occurrences',
    });
    expect(projection.json<{ occurrences: unknown[] }>().occurrences).toEqual(
      [],
    );
  });

  it('keeps an overdue obligation pending and expires the optional one at 48 h, never the undated one', async () => {
    const optional = (await post(body, keys[0])).json();
    const mandatory = (
      await post({ ...body, mandatory: true }, keys[1])
    ).json();
    const undated = (await post({ ...body, dueOn: null }, keys[2])).json();
    const statuses = async (
      lifecycle: 'active' | 'archived' = 'active',
    ): Promise<Record<string, string>> =>
      Object.fromEntries(
        (
          await application.inject({
            headers: auth,
            method: 'GET',
            url: `/api/v1/forecast-events?lifecycle=${lifecycle}`,
          })
        )
          .json<EventBody[]>()
          .map((item) => [item.id, item.status]),
      );
    now = new Date('2026-12-04T02:59:59.999Z');
    expect(await statuses()).toEqual({
      [mandatory.id]: 'overdue',
      [optional.id]: 'overdue',
      [undated.id]: 'undated',
    });
    expect(await statuses('archived')).toEqual({});
    // ADR-045: at due + 48 h the optional event leaves the active list and
    // shows among the archived before the 14-day worker persists it.
    now = new Date('2026-12-04T03:00:00.000Z');
    expect(await statuses()).toEqual({
      [mandatory.id]: 'overdue',
      [undated.id]: 'undated',
    });
    expect(await statuses('archived')).toEqual({ [optional.id]: 'expired' });
    now = new Date('2027-06-01T12:00:00.000Z');
    expect(await statuses()).toEqual({
      [mandatory.id]: 'overdue',
      [undated.id]: 'undated',
    });
  });

  it('refuses to restore an expired optional event (422) and reactivates it by rescheduling', async () => {
    const created = (await post(body)).json();
    const url = `/api/v1/forecast-events/${created.id}`;
    const archived = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { action: 'archive' },
      url: `${url}/lifecycle`,
    });
    expect(archived.statusCode).toBe(200);
    now = new Date('2026-12-04T03:00:00.000Z');
    const restore = await application.inject({
      headers: { ...auth, 'if-match': '2' },
      method: 'POST',
      payload: { action: 'restore' },
      url: `${url}/lifecycle`,
    });
    expect(restore.statusCode).toBe(422);
    expect(restore.json()).toMatchObject({
      error: {
        code: 'FORECAST_EVENT_EXPIRED',
        message: 'Reagende o evento para restaurá-lo.',
      },
    });
    const moved = await application.inject({
      headers: { ...auth, 'if-match': '2' },
      method: 'POST',
      payload: { dueOn: '2026-12-20' },
      url: `${url}/reschedule`,
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({
      lifecycle: 'active',
      status: 'upcoming',
      version: 3,
    });
    expect(
      events.writes.at(-1)?.auditEvents.map((item) => item.action),
    ).toEqual(['updated', 'unarchived']);
  });

  it('accepts a due instant on the due date only', async () => {
    const timed = await post({ ...body, dueAt: '2026-12-01T20:00:00-03:00' });
    expect(timed.statusCode).toBe(201);
    expect(timed.json()).toMatchObject({
      dueAt: '2026-12-01T23:00:00.000Z',
      dueInstant: '2026-12-01T23:00:00.000Z',
    });
    const off = await post(
      { ...body, dueAt: '2026-12-02T20:00:00-03:00' },
      keys[1],
    );
    expect(off.statusCode).toBe(422);
  });

  it('validates creation strictly', async () => {
    for (const [payload, status] of [
      [{ ...body, amount: 100 }, 400],
      [{ ...body, autoPay: true }, 400],
      [{ ...body, dueOn: '01/12/2026' }, 400],
      [{ ...body, dueAt: '2026-12-01T20:00:00' }, 400],
      [{ ...body, amount: '0.00' }, 422],
      [{ ...body, dueOn: '2026-11-29' }, 422],
      [{ ...body, dueOn: '2027-11-30' }, 422],
      [{ ...body, dueOn: '2027-02-30' }, 422],
      [{ ...body, dueAt: '2026-12-01T20:00:00Z', dueOn: null }, 422],
      [{ ...body, counterpartyId: keys[3], counterpartyName: 'Cliente' }, 422],
    ] as const) {
      const response = await application.inject({
        headers: { ...auth, 'idempotency-key': keys[2] },
        method: 'POST',
        payload,
        url: '/api/v1/forecast-events',
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(status);
    }
    const missingKey = await application.inject({
      headers: auth,
      method: 'POST',
      payload: body,
      url: '/api/v1/forecast-events',
    });
    expect(missingKey.statusCode).toBe(400);
    expect(events.writes).toHaveLength(0);
  });

  it('updates and reschedules with If-Match (428 missing, 409 stale) keeping the occurrence id', async () => {
    const created = (await post(body)).json();
    const url = `/api/v1/forecast-events/${created.id}`;
    const missing = await application.inject({
      headers: auth,
      method: 'PATCH',
      payload: { amount: '150.00' },
      url,
    });
    expect(missing.statusCode).toBe(428);
    const updated = await application.inject({
      headers: { ...auth, 'if-match': '"1"' },
      method: 'PATCH',
      payload: { amount: '150.00', mandatory: true },
      url,
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      amount: '150.00',
      dueOn: '2026-12-01',
      mandatory: true,
      version: 2,
    });
    const stale = await application.inject({
      headers: { ...auth, 'if-match': '1' },
      method: 'POST',
      payload: { dueOn: '2027-01-10' },
      url: `${url}/reschedule`,
    });
    expect(stale.statusCode).toBe(409);
    const moved = await application.inject({
      headers: { ...auth, 'if-match': '2' },
      method: 'POST',
      payload: { dueAt: '2027-01-10T09:00:00-03:00', dueOn: '2027-01-10' },
      url: `${url}/reschedule`,
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({
      dueAt: '2027-01-10T12:00:00.000Z',
      dueOn: '2027-01-10',
      occurrenceId: `e.${created.id}`,
      version: 3,
    });
    const past = await application.inject({
      headers: { ...auth, 'if-match': '3' },
      method: 'POST',
      payload: { dueOn: '2026-11-29' },
      url: `${url}/reschedule`,
    });
    expect(past.statusCode).toBe(422);
    const ambiguous = await application.inject({
      headers: { ...auth, 'if-match': '3' },
      method: 'POST',
      payload: { due: null, dueOn: '2027-01-10' },
      url: `${url}/reschedule`,
    });
    expect(ambiguous.statusCode).toBe(400);
    const cleared = await application.inject({
      headers: { ...auth, 'if-match': '3' },
      method: 'POST',
      payload: { due: null },
      url: `${url}/reschedule`,
    });
    expect(cleared.json()).toMatchObject({
      dueAt: null,
      dueOn: null,
      status: 'undated',
      version: 4,
    });
  });

  it('archives, restores, trashes and restores from the trash; other holders get 404', async () => {
    const created = (await post(body)).json();
    const url = `/api/v1/forecast-events/${created.id}`;
    const act = (
      action: string,
      version: number,
      headers: Record<string, string> = auth,
    ): Promise<{ statusCode: number; json: () => EventBody }> =>
      application
        .inject({
          headers: { ...headers, 'if-match': String(version) },
          method: 'POST',
          payload: { action },
          url: `${url}/lifecycle`,
        })
        .then((response) => ({
          json: (): EventBody => response.json<EventBody>(),
          statusCode: response.statusCode,
        }));
    expect((await act('archive', 1, otherAuth)).statusCode).toBe(404);
    expect(
      (
        await application.inject({
          headers: otherAuth,
          method: 'GET',
          url,
        })
      ).statusCode,
    ).toBe(404);
    expect((await act('archive', 1)).json().lifecycle).toBe('archived');
    const archived = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/forecast-events?lifecycle=archived',
    });
    expect(archived.json<EventBody[]>().map((item) => item.id)).toEqual([
      created.id,
    ]);
    expect((await act('trash', 2)).json().lifecycle).toBe('trashed');
    expect((await act('restore', 3)).statusCode).toBe(422);
    expect((await act('restore-from-trash', 3)).json().lifecycle).toBe(
      'archived',
    );
    expect((await act('restore', 4)).json().lifecycle).toBe('active');
    expect((await act('delete', 5)).statusCode).toBe(400);
    expect(
      events.writes.flatMap((write) =>
        write.auditEvents.map((item) => item.action),
      ),
    ).toEqual([
      'created',
      'archived',
      'moved-to-trash',
      'restored-from-trash',
      'unarchived',
    ]);
    const unknown = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/forecast-events?lifecycle=paused',
    });
    expect(unknown.statusCode).toBe(400);
  });
});

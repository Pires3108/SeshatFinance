import {
  Account,
  AccountType,
  Category,
  Counterparty,
  Currency,
  ForecastEventExpiredError,
  ForecastEventLifecycleError,
  InvalidForecastEventError,
  Money,
  type ForecastEvent,
  type RecurrenceRule,
  type ForecastWindow,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import type { IdempotencyRequest } from '../ports/idempotency.js';
import { canonicalTimeZone, ForecastCalendar } from './forecast-calendar.js';
import type { ForecastReferenceSources } from './forecast-references.js';
import {
  EventForecastSource,
  ListForecastOccurrencesUseCase,
  RecurrenceForecastSource,
} from './list-forecast-occurrences.js';
import {
  ChangeForecastEventLifecycleUseCase,
  CreateForecastEventUseCase,
  ForecastEventNotFoundError,
  ForecastEventVersionConflictError,
  GetForecastEventUseCase,
  InvalidForecastEventReferenceError,
  ListForecastEventsUseCase,
  parseForecastEventResponse as parse,
  RescheduleForecastEventUseCase,
  serializeForecastEventResponse as serialize,
  UpdateForecastEventUseCase,
  type CreateForecastEventCommand,
  type ForecastEventRepository,
  type ForecastEventWrite,
} from './manage-forecast-event.js';

const ownerId = 'owner-id';
const otherId = 'other-owner';
const brl = Currency.create('BRL', 2);

/** 2026-11-30 22:30 in São Paulo, already 2026-12-01 in UTC. */
function mutableClock(start = '2026-12-01T01:30:00.000Z'): {
  now: () => Date;
  set: (value: string) => void;
} {
  let current = new Date(start);
  return {
    now: (): Date => new Date(current.getTime()),
    set: (value: string): void => {
      current = new Date(value);
    },
  };
}

function identifiers(): { generate: () => string } {
  let next = 0;
  return {
    generate: (): string =>
      `00000000-0000-4000-8000-${String((next += 1)).padStart(12, '0')}`,
  };
}

function profiles(
  timeZone: string | null = null,
): ConstructorParameters<typeof ForecastCalendar>[0] {
  return {
    findById: (): Promise<never> =>
      Promise.resolve((timeZone === null ? null : { timeZone }) as never),
  };
}

class MemoryEvents implements ForecastEventRepository {
  public readonly writes: ForecastEventWrite[] = [];
  public readonly responses = new Map<string, string>();
  public readonly events = new Map<string, string>();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return Promise.resolve(this.responses.get(request.key) ?? null);
  }

  public findByIdForOwner(
    id: string,
    owner: string,
  ): Promise<ForecastEvent | null> {
    const stored = this.events.get(id);
    if (stored === undefined) return Promise.resolve(null);
    const event = parse(stored);
    return Promise.resolve(event.ownerId === owner ? event : null);
  }

  public listForOwner(
    owner: string,
    lifecycle: ForecastEvent['lifecycle'],
  ): Promise<readonly ForecastEvent[]> {
    return Promise.resolve(
      this.all().filter(
        (event) => event.ownerId === owner && event.lifecycle === lifecycle,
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
            event.ownerId === owner &&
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
    serializeEvent: (event: ForecastEvent) => string,
  ): Promise<string> {
    const response = serializeEvent(write.event);
    this.writes.push(write);
    this.events.set(write.event.id, response);
    this.responses.set(request.key, response);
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
    this.events.set(id, serialize(write.event));
    return write.event;
  }

  private all(): ForecastEvent[] {
    return [...this.events.values()].map(parse);
  }
}

function references(): ForecastReferenceSources {
  const accounts = new Map([
    [
      'account-id',
      Account.create({
        color: null,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        description: null,
        icon: null,
        id: 'account-id',
        initialBalance: Money.fromDecimal('5000', brl),
        institution: null,
        name: 'Conta corrente',
        ownerId,
        type: AccountType.create('checking'),
      }),
    ],
  ]);
  const categories = new Map([
    [
      'income',
      Category.create({
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        id: 'income',
        name: 'Receitas',
        ownerId,
        parentCategoryId: null,
      }),
    ],
  ]);
  const counterparties = new Map([
    [
      'client',
      Counterparty.create({
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        document: null,
        email: null,
        id: 'client',
        name: 'Cliente',
        notes: null,
        ownerId,
        phone: null,
        type: 'person',
      }),
    ],
  ]);
  const owned = <T>(
    map: Map<string, T>,
  ): {
    findByIdForOwner: (id: string, owner: string) => Promise<T | null>;
  } => ({
    findByIdForOwner: (id: string, owner: string): Promise<T | null> =>
      Promise.resolve(owner === ownerId ? (map.get(id) ?? null) : null),
  });
  return {
    accounts: owned(accounts),
    categories: owned(categories),
    costCenters: { findByIdForOwner: () => Promise.resolve(null) },
    counterparties: owned(counterparties),
  };
}

const command = (
  overrides: Partial<CreateForecastEventCommand> = {},
): CreateForecastEventCommand => ({
  actorId: ownerId,
  amount: '100.00',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Freela',
  dueOn: '2026-12-10',
  idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b00',
  kind: 'income',
  mandatory: false,
  ...overrides,
});

function setup(timeZone: string | null = null): {
  clock: ReturnType<typeof mutableClock>;
  events: MemoryEvents;
  calendar: ForecastCalendar;
  create: CreateForecastEventUseCase;
  ids: { generate: () => string };
} {
  const clock = mutableClock();
  const events = new MemoryEvents();
  const calendar = new ForecastCalendar(profiles(timeZone), clock);
  const ids = identifiers();
  return {
    calendar,
    clock,
    create: new CreateForecastEventUseCase(
      events,
      references(),
      calendar,
      clock,
      ids,
    ),
    events,
    ids,
  };
}

describe('future event use cases (US-061, ADR-045)', () => {
  it('registers an optional income of 100,00 BRL, audits it and replays the key', async () => {
    const { create, events } = setup();
    const view = await create.execute(command());
    expect(view.status).toBe('upcoming');
    expect(view.dueInstant?.toISOString()).toBe('2026-12-11T03:00:00.000Z');
    expect(view.event.toSnapshot()).toMatchObject({
      amount: { amount: '100.00' },
      dueOn: '2026-12-10',
      lifecycle: 'active',
      ownerId,
      timeZone: 'America/Sao_Paulo',
      version: 1,
    });
    expect(events.writes[0]?.auditEvents[0]).toMatchObject({
      action: 'created',
      resourceType: 'forecast-event',
    });
    const replay = await create.execute(command());
    expect(replay.event.id).toBe(view.event.id);
    expect(events.writes).toHaveLength(1);
  });

  it('copies the profile zone and decides "today" in it', async () => {
    const { create } = setup('America/New_York');
    // 2026-11-30 20:30 in New York: 30/11 is still today there.
    const view = await create.execute(command({ dueOn: '2026-11-30' }));
    expect(view.event.timeZone).toBe('America/New_York');
    await expect(
      create.execute(
        command({
          dueOn: '2026-11-29',
          idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b01',
        }),
      ),
    ).rejects.toThrow(InvalidForecastEventError);
  });

  it('copies the canonical IANA name of a zone alias (CET → Europe/Brussels)', async () => {
    const { create } = setup('CET');
    const view = await create.execute(
      command({ dueAt: '2027-07-14T22:30:00Z', dueOn: '2027-07-15' }),
    );
    expect(view.event.timeZone).toBe('Europe/Brussels');
    expect(canonicalTimeZone('america/sao_paulo')).toBe('America/Sao_Paulo');
    expect(canonicalTimeZone('Mars/Olympus')).toBe('Mars/Olympus');
  });

  it('accepts an undated event and a due instant on the due date', async () => {
    const { create } = setup();
    const undated = await create.execute(command({ dueOn: null }));
    expect(undated.status).toBe('undated');
    expect(undated.dueInstant).toBeNull();
    const timed = await create.execute(
      command({
        dueAt: '2026-12-10T10:00:00-03:00',
        idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b02',
      }),
    );
    expect(timed.dueInstant?.toISOString()).toBe('2026-12-10T13:00:00.000Z');
    await expect(
      create.execute(
        command({
          dueAt: '2026-12-10T10:00:00-03:00',
          dueOn: null,
          idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b03',
        }),
      ),
    ).rejects.toThrow(InvalidForecastEventError);
  });

  it('refuses references the holder does not own', async () => {
    const { create } = setup();
    await expect(
      create.execute(command({ accountId: 'foreign' })),
    ).rejects.toThrow(InvalidForecastEventReferenceError);
    await expect(
      create.execute(command({ counterpartyId: 'nobody' })),
    ).rejects.toThrow(InvalidForecastEventReferenceError);
    const ok = await create.execute(
      command({
        accountId: 'account-id',
        categoryId: 'income',
        counterpartyId: 'client',
      }),
    );
    expect(ok.event.terms().counterpartyId).toBe('client');
  });

  it('shows the event in the projection without touching any balance', async () => {
    const { calendar, create, events } = setup();
    const view = await create.execute(command());
    const projection = await new ListForecastOccurrencesUseCase(
      [
        new RecurrenceForecastSource({
          listForProjection: (): Promise<readonly RecurrenceRule[]> =>
            Promise.resolve([]),
        }),
        new EventForecastSource(events),
      ],
      calendar,
    ).execute({ actorId: ownerId });
    expect(projection.occurrences).toHaveLength(1);
    expect(projection.occurrences[0]).toMatchObject({
      eventId: view.event.id,
      id: `e.${view.event.id}`,
      source: 'event',
    });
    expect(projection.totals[0]?.income.toDecimal()).toBe('100.00');
    const other = await new ListForecastOccurrencesUseCase(
      [new EventForecastSource(events)],
      calendar,
    ).execute({ actorId: otherId });
    expect(other.occurrences).toHaveLength(0);
  });

  it('counts events against the occurrence limit', async () => {
    const { calendar } = setup();
    const source = new EventForecastSource({
      listForProjection: (_owner, _window, limit) =>
        Promise.resolve(new Array(limit + 1).fill(null) as ForecastEvent[]),
    });
    await expect(
      new ListForecastOccurrencesUseCase([source], calendar).execute({
        actorId: ownerId,
      }),
    ).rejects.toThrow(/narrow it/u);
  });

  it('updates with If-Match and refuses a stale version', async () => {
    const { clock, create, events, ids } = setup();
    const created = await create.execute(command());
    const update = new UpdateForecastEventUseCase(
      events,
      references(),
      clock,
      ids,
    );
    const updated = await update.execute({
      actorId: ownerId,
      amount: '120.00',
      eventId: created.event.id,
      expectedVersion: 1,
      mandatory: true,
    });
    expect(updated.event.version).toBe(2);
    expect(updated.event.terms().amount.toDecimal()).toBe('120.00');
    expect(updated.event.due?.on.toString()).toBe('2026-12-10');
    await expect(
      update.execute({
        actorId: ownerId,
        eventId: created.event.id,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ForecastEventVersionConflictError);
    await expect(
      update.execute({
        actorId: otherId,
        eventId: created.event.id,
        expectedVersion: 2,
      }),
    ).rejects.toThrow(ForecastEventNotFoundError);
    await expect(
      update.execute({
        actorId: ownerId,
        currencyCode: 'USD',
        eventId: created.event.id,
        expectedVersion: 2,
      }),
    ).rejects.toThrow(InvalidForecastEventError);
  });

  it('keeps an overdue obligation visible as pending as the clock advances', async () => {
    const { clock, create, events } = setup();
    const optional = await create.execute(command({ dueOn: '2026-12-01' }));
    const mandatory = await create.execute(
      command({
        dueOn: '2026-12-01',
        idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b04',
        mandatory: true,
      }),
    );
    const undated = await create.execute(
      command({
        dueOn: null,
        idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b05',
      }),
    );
    const list = new ListForecastEventsUseCase(events, clock);
    const statuses = async (
      lifecycle: 'active' | 'archived' = 'active',
    ): Promise<Record<string, string>> =>
      Object.fromEntries(
        (await list.execute(ownerId, lifecycle)).map((view) => [
          view.event.id,
          view.status,
        ]),
      );
    // Due instant: 2026-12-02T03:00Z. 48 h later: 2026-12-04T03:00Z.
    clock.set('2026-12-04T02:59:59.999Z');
    expect(await statuses()).toEqual({
      [mandatory.event.id]: 'overdue',
      [optional.event.id]: 'overdue',
      [undated.event.id]: 'undated',
    });
    expect(await statuses('archived')).toEqual({});
    // At exactly due + 48 h the optional event leaves the active list and
    // is listed among the archived, its stored lifecycle still active.
    clock.set('2026-12-04T03:00:00.000Z');
    expect(await statuses()).toEqual({
      [mandatory.event.id]: 'overdue',
      [undated.event.id]: 'undated',
    });
    expect(await statuses('archived')).toEqual({
      [optional.event.id]: 'expired',
    });
    expect((await list.execute(ownerId, 'archived'))[0]?.event.lifecycle).toBe(
      'active',
    );
    clock.set('2027-12-04T03:00:00.000Z');
    expect(await statuses()).toEqual({
      [mandatory.event.id]: 'overdue',
      [undated.event.id]: 'undated',
    });
    expect(
      await new GetForecastEventUseCase(events, clock).execute({
        actorId: ownerId,
        eventId: mandatory.event.id,
      }),
    ).toMatchObject({ status: 'overdue' });
  });

  it('reschedules from today in the event zone and keeps the occurrence id', async () => {
    const { calendar, clock, create, events, ids } = setup();
    const created = await create.execute(command());
    const reschedule = new RescheduleForecastEventUseCase(
      events,
      calendar,
      clock,
      ids,
    );
    const moved = await reschedule.execute({
      actorId: ownerId,
      dueOn: '2026-11-30',
      eventId: created.event.id,
      expectedVersion: 1,
    });
    expect(moved.event.due?.on.toString()).toBe('2026-11-30');
    expect(moved.event.id).toBe(created.event.id);
    expect(
      events.writes.at(-1)?.auditEvents.map((item) => item.action),
    ).toEqual(['updated']);
    await expect(
      reschedule.execute({
        actorId: ownerId,
        dueOn: '2026-11-29',
        eventId: created.event.id,
        expectedVersion: 2,
      }),
    ).rejects.toThrow(InvalidForecastEventError);
    const undated = await reschedule.execute({
      actorId: ownerId,
      dueOn: null,
      eventId: created.event.id,
      expectedVersion: 2,
    });
    expect(undated.status).toBe('undated');
  });

  it('archives, restores, trashes and restores from the trash with an audit each', async () => {
    const { clock, create, events, ids } = setup();
    const created = await create.execute(command());
    const lifecycle = new ChangeForecastEventLifecycleUseCase(
      events,
      clock,
      ids,
    );
    const run = (
      action: 'archive' | 'restore' | 'trash' | 'restore-from-trash',
      expectedVersion: number,
    ): Promise<unknown> =>
      lifecycle.execute({
        action,
        actorId: ownerId,
        eventId: created.event.id,
        expectedVersion,
      });
    await run('archive', 1);
    await run('trash', 2);
    await run('restore-from-trash', 3);
    await run('restore', 4);
    await expect(run('restore', 5)).rejects.toThrow(
      ForecastEventLifecycleError,
    );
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
    const list = new ListForecastEventsUseCase(events, clock);
    expect(await list.execute(ownerId)).toHaveLength(1);
    expect(await list.execute(ownerId, 'archived')).toHaveLength(0);
  });

  it('refuses to restore an expired optional event; rescheduling reactivates it with an unarchived audit', async () => {
    const { calendar, clock, create, events, ids } = setup();
    const created = await create.execute(command({ dueOn: '2026-12-01' }));
    const lifecycle = new ChangeForecastEventLifecycleUseCase(
      events,
      clock,
      ids,
    );
    await lifecycle.execute({
      action: 'archive',
      actorId: ownerId,
      eventId: created.event.id,
      expectedVersion: 1,
    });
    clock.set('2026-12-04T03:00:00.000Z');
    await expect(
      lifecycle.execute({
        action: 'restore',
        actorId: ownerId,
        eventId: created.event.id,
        expectedVersion: 2,
      }),
    ).rejects.toThrow(ForecastEventExpiredError);
    const moved = await new RescheduleForecastEventUseCase(
      events,
      calendar,
      clock,
      ids,
    ).execute({
      actorId: ownerId,
      dueOn: '2026-12-20',
      eventId: created.event.id,
      expectedVersion: 2,
    });
    expect(moved).toMatchObject({ status: 'upcoming' });
    expect(moved.event.lifecycle).toBe('active');
    expect(
      events.writes.at(-1)?.auditEvents.map((item) => item.action),
    ).toEqual(['updated', 'unarchived']);
    expect(
      (await new ListForecastEventsUseCase(events, clock).execute(ownerId)).map(
        (view) => view.event.id,
      ),
    ).toEqual([created.event.id]);
  });
});

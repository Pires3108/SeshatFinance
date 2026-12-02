import {
  CivilDate,
  Currency,
  ForecastEvent,
  Money,
  SYSTEM_AUDIT_ACTOR_ID,
  type ForecastEventDue,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  ArchiveExpiredOptionalEventsUseCase,
  type ArchiveCandidateCursor,
  type ArchiveExpiredOptionalEventsRepository,
} from './archive-expired-optional-events.js';
import {
  ForecastEventVersionConflictError,
  type ForecastEventWrite,
} from './manage-forecast-event.js';

const ownerId = '00000000-0000-4000-8000-0000000000a1';
const brl = Currency.create('BRL', 2);
const createdAt = new Date('2026-11-01T12:00:00.000Z');

/** Memory events with the conditional write of the PostgreSQL adapter. */
class MemoryEvents implements ArchiveExpiredOptionalEventsRepository {
  public readonly writes: ForecastEventWrite[] = [];
  private readonly stored = new Map<string, ForecastEvent>();

  public add(event: ForecastEvent): void {
    this.stored.set(event.id, ForecastEvent.restore(event.toSnapshot()));
  }

  public get(id: string): ForecastEvent {
    const event = this.stored.get(id);
    if (event === undefined) throw new Error('missing event');
    return ForecastEvent.restore(event.toSnapshot());
  }

  public listArchiveCandidates(
    _now?: Date,
    limit = Number.MAX_SAFE_INTEGER,
    after: ArchiveCandidateCursor | null = null,
  ): Promise<readonly ForecastEvent[]> {
    const key = (event: ForecastEvent): string =>
      `${event.due?.on.toString() ?? ''}|${event.id}`;
    const from = after === null ? '' : `${after.dueOn}|${after.id}`;
    return Promise.resolve(
      [...this.stored.values()]
        .filter(
          (event) =>
            event.lifecycle === 'active' &&
            !event.mandatory &&
            event.due !== null &&
            key(event) > from,
        )
        .sort((left, right) => (key(left) < key(right) ? -1 : 1))
        .slice(0, limit)
        .map((event) => ForecastEvent.restore(event.toSnapshot())),
    );
  }

  public saveAtomically(
    id: string,
    owner: string,
    expectedVersion: number,
    build: (event: ForecastEvent) => ForecastEventWrite,
  ): Promise<ForecastEvent | null> {
    const current = this.stored.get(id);
    if (current?.isOwnedBy(owner) !== true) return Promise.resolve(null);
    if (current.version !== expectedVersion) {
      return Promise.reject(new ForecastEventVersionConflictError());
    }
    const write = build(ForecastEvent.restore(current.toSnapshot()));
    this.stored.set(id, write.event);
    this.writes.push(write);
    return Promise.resolve(write.event);
  }
}

function event(
  id: string,
  due: ForecastEventDue,
  options: Readonly<{ mandatory?: boolean; timeZone?: string }> = {},
): ForecastEvent {
  return ForecastEvent.create({
    createdAt,
    due,
    id,
    ownerId,
    terms: {
      accountId: null,
      amount: Money.fromDecimal('100.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      description: 'Bônus',
      kind: 'income',
      mandatory: options.mandatory ?? false,
      subcategoryId: null,
    },
    timeZone: options.timeZone ?? 'America/Sao_Paulo',
    today: due?.on ?? CivilDate.parse('2026-11-01'),
  });
}

const onDate = (value: string): ForecastEventDue => ({
  at: null,
  on: CivilDate.parse(value),
});
const atInstant = (on: string, at: string): ForecastEventDue => ({
  at: new Date(at),
  on: CivilDate.parse(on),
});

function job(
  events: MemoryEvents,
  now: string,
): ArchiveExpiredOptionalEventsUseCase {
  let next = 0;
  return new ArchiveExpiredOptionalEventsUseCase(
    events,
    { now: (): Date => new Date(now) },
    {
      generate: (): string =>
        `00000000-0000-4000-8000-${String((next += 1)).padStart(12, '0')}`,
    },
  );
}

const ids = {
  dateOnly: '00000000-0000-4000-8000-0000000000b1',
  instant: '00000000-0000-4000-8000-0000000000b2',
  newYork: '00000000-0000-4000-8000-0000000000b3',
  obligation: '00000000-0000-4000-8000-0000000000b4',
  undated: '00000000-0000-4000-8000-0000000000b5',
} as const;

describe('ArchiveExpiredOptionalEventsUseCase (US-063)', () => {
  it('persists archived only for optional dated events 14 days past due', async () => {
    const events = new MemoryEvents();
    events.add(event(ids.dateOnly, onDate('2026-12-10')));
    events.add(
      event(ids.obligation, onDate('2026-12-10'), { mandatory: true }),
    );
    events.add(event(ids.undated, null));

    const result = await job(events, '2027-06-01T12:00:00.000Z').execute();

    expect(result).toEqual({ archived: 1, failed: 0, skipped: 0 });
    expect(events.get(ids.dateOnly).lifecycle).toBe('archived');
    expect(events.get(ids.obligation).lifecycle).toBe('active');
    expect(events.get(ids.undated).lifecycle).toBe('active');
    expect(events.writes).toHaveLength(1);
    const [audit] = events.writes[0]?.auditEvents ?? [];
    expect(audit?.toSnapshot()).toMatchObject({
      action: 'archived',
      actorId: SYSTEM_AUDIT_ACTOR_ID,
      ownerId,
      resourceId: ids.dateOnly,
      resourceType: 'forecast-event',
    });
  });

  it('a second run changes nothing', async () => {
    const events = new MemoryEvents();
    events.add(event(ids.dateOnly, onDate('2026-12-10')));
    const now = '2026-12-25T03:00:00.000Z';

    expect(await job(events, now).execute()).toEqual({
      archived: 1,
      failed: 0,
      skipped: 0,
    });
    const version = events.get(ids.dateOnly).version;
    expect(await job(events, now).execute()).toEqual({
      archived: 0,
      failed: 0,
      skipped: 0,
    });
    expect(events.get(ids.dateOnly).version).toBe(version);
    expect(events.writes).toHaveLength(1);
  });

  it('undated events are never archived', async () => {
    const events = new MemoryEvents();
    events.add(event(ids.undated, null));
    for (const now of [
      '2026-12-03T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
      '2036-12-01T00:00:00.000Z',
    ]) {
      await job(events, now).execute();
    }
    expect(events.get(ids.undated).lifecycle).toBe('active');
    expect(events.writes).toHaveLength(0);
  });

  it('obligations are never archived, even 14 days past due', async () => {
    const events = new MemoryEvents();
    events.add(
      event(ids.obligation, onDate('2026-12-10'), { mandatory: true }),
    );
    await job(events, '2026-12-25T03:00:00.000Z').execute();
    await job(events, '2036-12-25T03:00:00.000Z').execute();
    expect(events.get(ids.obligation).lifecycle).toBe('active');
    expect(events.writes).toHaveLength(0);
  });

  it.each([
    {
      due: atInstant('2026-12-02', '2026-12-02T13:00:00.000Z'),
      exact: '2026-12-16T13:00:00.000Z',
      before: '2026-12-16T12:59:59.999Z',
      name: 'instant',
      timeZone: 'America/Sao_Paulo',
    },
    {
      due: onDate('2026-12-10'),
      exact: '2026-12-25T03:00:00.000Z',
      before: '2026-12-25T02:59:59.999Z',
      name: 'date only in São Paulo',
      timeZone: 'America/Sao_Paulo',
    },
    {
      due: onDate('2027-03-13'),
      exact: '2027-03-28T05:00:00.000Z',
      before: '2027-03-28T04:59:59.999Z',
      name: 'date only across DST in New York',
      timeZone: 'America/New_York',
    },
  ])(
    'writes the archive at the exact 14-day instant, not 1 ms before ($name)',
    async ({ due, exact, before, timeZone }) => {
      const events = new MemoryEvents();
      events.add(event(ids.instant, due, { timeZone }));

      expect(await job(events, before).execute()).toEqual({
        archived: 0,
        failed: 0,
        skipped: 0,
      });
      expect(events.get(ids.instant).lifecycle).toBe('active');

      expect(await job(events, exact).execute()).toEqual({
        archived: 1,
        failed: 0,
        skipped: 0,
      });
      const archived = events.get(ids.instant);
      expect(archived.lifecycle).toBe('archived');
      expect(archived.toSnapshot().archivedAt?.toISOString()).toBe(exact);
    },
  );

  it('does not re-archive an event rescheduled after it was read', async () => {
    const events = new MemoryEvents();
    events.add(event(ids.dateOnly, onDate('2026-12-10')));
    const now = new Date('2026-12-25T03:00:00.000Z');
    const stale = (await events.listArchiveCandidates())[0];
    if (stale === undefined) throw new Error('missing candidate');
    // The holder reschedules it before the job writes.
    await events.saveAtomically(
      ids.dateOnly,
      ownerId,
      stale.version,
      (item) => {
        item.reschedule(
          onDate('2027-01-05'),
          CivilDate.parse('2026-12-24'),
          now,
        );
        return { auditEvents: [], event: item };
      },
    );
    const racing = new ArchiveExpiredOptionalEventsUseCase(
      {
        listArchiveCandidates: () => Promise.resolve([stale]),
        saveAtomically: (...args) => events.saveAtomically(...args),
      },
      { now: (): Date => now },
      { generate: (): string => '00000000-0000-4000-8000-0000000000c1' },
    );

    expect(await racing.execute()).toEqual({
      archived: 0,
      failed: 0,
      skipped: 1,
    });
    expect(await job(events, now.toISOString()).execute()).toEqual({
      archived: 0,
      failed: 0,
      skipped: 0,
    });
    expect(events.get(ids.dateOnly).lifecycle).toBe('active');
  });

  it('reports a failing candidate and pages past it to archive the next ones', async () => {
    const events = new MemoryEvents();
    events.add(event(ids.dateOnly, onDate('2026-12-10')));
    events.add(event(ids.instant, onDate('2026-12-11')));
    const failing = '00000000-0000-4000-8000-0000000000b1';
    const useCase = new ArchiveExpiredOptionalEventsUseCase(
      {
        listArchiveCandidates: (now, limit, after) =>
          events.listArchiveCandidates(now, limit, after),
        saveAtomically: (id, ...rest) =>
          id === failing
            ? Promise.reject(new Error('connection reset'))
            : events.saveAtomically(id, ...rest),
      },
      { now: (): Date => new Date('2027-01-31T00:00:00.000Z') },
      { generate: (): string => '00000000-0000-4000-8000-0000000000c2' },
      1,
    );
    expect(await useCase.execute()).toEqual({
      archived: 1,
      failed: 1,
      skipped: 0,
    });
    expect(events.get(ids.dateOnly).lifecycle).toBe('active');
    expect(events.get(ids.instant).lifecycle).toBe('archived');
  });
});

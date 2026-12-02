import {
  CivilDate,
  Currency,
  encodeRecurrenceOccurrenceId,
  ForecastEvent,
  ForecastOccurrenceResolution,
  Money,
  RecurrenceRule,
  resolveOccurrence,
  decodeOccurrenceId,
  type ForecastEventLifecycle,
  type RecurrenceTerms,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { MemoryOccurrenceStore } from './forecast-occurrence-test-store.js';
import {
  InvalidForecastCursorError,
  ListOverdueForecastOccurrencesUseCase,
  type OverdueOccurrenceList,
} from './list-overdue-forecast-occurrences.js';

const ownerId = 'owner-id';
const brl = Currency.create('BRL', 2);
const obligationId = '00000000-0000-4000-8000-0000000000e1';
const optionalId = '00000000-0000-4000-8000-0000000000e2';
const otherOwnerRuleId = '00000000-0000-4000-8000-0000000000e3';
const eventId = '00000000-0000-4000-8000-0000000000e4';

const terms: RecurrenceTerms = {
  accountId: null,
  amount: Money.fromDecimal('80.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  customUnit: null,
  description: 'Condomínio',
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  kind: 'expense',
  mandatory: true,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: null,
  subcategoryId: null,
};

function rule(
  id: string,
  startOn: string,
  changes: Partial<RecurrenceTerms> = {},
  owner = ownerId,
): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: new Date('2024-01-01T12:00:00.000Z'),
    id,
    ownerId: owner,
    startOn: CivilDate.parse(startOn),
    terms: { ...terms, ...changes },
    timeZone: 'America/Sao_Paulo',
  });
}

/** Monthly obligation on day 10 since 2025-01-10: 23 overdue by 2026-11-30. */
const obligation = rule(obligationId, '2025-01-10');
/** Daily optional rule from 2026-11-25. */
const optional = rule(optionalId, '2026-11-25', {
  frequency: 'daily',
  mandatory: false,
});
const foreign = rule(otherOwnerRuleId, '2025-01-01', {}, 'other-id');

function overdueEvent(): ForecastEvent {
  return ForecastEvent.create({
    createdAt: new Date('2026-10-01T12:00:00.000Z'),
    due: {
      at: new Date('2026-10-15T13:00:00.000Z'),
      on: CivilDate.parse('2026-10-15'),
    },
    id: eventId,
    ownerId,
    terms: {
      accountId: null,
      amount: Money.fromDecimal('500.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      description: 'IPVA',
      kind: 'expense',
      mandatory: true,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
    today: CivilDate.parse('2026-10-01'),
  });
}

function setup(nowIso = '2026-11-30T15:00:00.000Z'): {
  list: (
    list: OverdueOccurrenceList,
    cursor?: string,
    limit?: number,
  ) => ReturnType<ListOverdueForecastOccurrencesUseCase['execute']>;
  store: MemoryOccurrenceStore;
} {
  const store = new MemoryOccurrenceStore();
  const event = overdueEvent();
  const useCase = new ListOverdueForecastOccurrencesUseCase(
    {
      listForProjection: (owner) =>
        Promise.resolve(
          [obligation, optional, foreign].filter((item) =>
            item.isOwnedBy(owner),
          ),
        ),
    },
    store,
    {
      listForOwner: (owner: string, lifecycle: ForecastEventLifecycle) =>
        Promise.resolve(
          owner === ownerId && lifecycle === 'active' ? [event] : [],
        ),
    },
    { now: (): Date => new Date(nowIso) },
  );
  return {
    list: (list, cursor, limit) =>
      useCase.execute({ actorId: ownerId, cursor, limit, list }),
    store,
  };
}

async function resolve(
  store: MemoryOccurrenceStore,
  occurrenceId: string,
  state: 'discarded' | 'rescheduled',
  on?: string,
): Promise<void> {
  const occurrence = resolveOccurrence(
    obligation,
    decodeOccurrenceId(occurrenceId),
  );
  if (occurrence === null) throw new Error('not an occurrence');
  const at = new Date('2026-11-01T12:00:00.000Z');
  const resolution =
    state === 'discarded'
      ? ForecastOccurrenceResolution.discard({
          createdAt: at,
          id: '00000000-0000-4000-8000-0000000000f8',
          occurrence,
          ownerId,
        })
      : ForecastOccurrenceResolution.reschedule({
          createdAt: at,
          id: '00000000-0000-4000-8000-0000000000f9',
          occurrence,
          on: CivilDate.parse(on ?? ''),
          ownerId,
        });
  await store.decideAtomically(
    {
      key: occurrenceId,
      operation: 'test',
      ownerId,
      payload: {},
      requestedAt: at,
    },
    { auditEvents: [], resolution, supersedes: null },
    '{}',
  );
}

const ofObligation = (date: string): string =>
  encodeRecurrenceOccurrenceId(obligationId, 1, CivilDate.parse(date));

describe('ListOverdueForecastOccurrencesUseCase: pending (US-063, INV-024)', () => {
  it('lists overdue obligations since the rule start, before the horizon, page by page', async () => {
    const { list } = setup();
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await list('pending', cursor, 10);
      pages += 1;
      expect(page.items.length).toBeLessThanOrEqual(10);
      for (const item of page.items) {
        expect(item.status).toBe('overdue');
        seen.push(
          `${item.occurrence.scheduledOn.toString()} ${item.occurrence.id}`,
        );
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    // 23 monthly obligations (2025-01-10 … 2026-11-10), the mandatory event
    // of 2026-10-15 and the optional daily dates still within 48 h:
    // 2026-11-28 (due 11-29 03:00Z, expires 12-01 03:00Z) and 2026-11-29.
    expect(seen).toHaveLength(23 + 1 + 2);
    expect(pages).toBe(3);
    expect(seen[0]).toBe(`2025-01-10 ${ofObligation('2025-01-10')}`);
    expect(seen).toContain(`2026-11-10 ${ofObligation('2026-11-10')}`);
    expect(seen).toContain(`2026-10-15 e.${eventId}`);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual(seen);
    // Today's date-only occurrence is not due before the end of the day.
    expect(seen.some((item) => item.startsWith('2026-11-30'))).toBe(false);
    // Another holder's rule never appears.
    expect(seen.some((item) => item.includes(otherOwnerRuleId))).toBe(false);
  });

  it('leaves out discarded dates and lists a reschedule that is overdue again on its new date', async () => {
    const { list, store } = setup('2026-12-15T15:00:00.000Z');
    await resolve(store, ofObligation('2025-02-10'), 'discarded');
    await resolve(
      store,
      ofObligation('2025-03-10'),
      'rescheduled',
      '2026-12-01',
    );

    const page = await list('pending', undefined, 100);
    const ids = page.items.map(
      (item) =>
        `${item.occurrence.scheduledOn.toString()} ${item.occurrence.id}`,
    );
    expect(ids).not.toContain(`2025-02-10 ${ofObligation('2025-02-10')}`);
    expect(ids).not.toContain(`2025-03-10 ${ofObligation('2025-03-10')}`);
    expect(ids).toContain(`2026-12-01 ${ofObligation('2025-03-10')}`);
    expect(page.nextCursor).toBeNull();
  });

  it('refuses a malformed cursor', async () => {
    const { list } = setup();
    await expect(list('pending', 'nope')).rejects.toThrow(
      InvalidForecastCursorError,
    );
    await expect(list('pending', '2026-02-30~x')).rejects.toThrow(
      InvalidForecastCursorError,
    );
  });
});

describe('ListOverdueForecastOccurrencesUseCase: archived (US-063, RF-063)', () => {
  it('lists optional recurrence occurrences 48 h or more past due, at the exact instant', async () => {
    // 2026-11-27 is due 2026-11-28T03:00Z and expires 2026-11-30T03:00Z.
    const before = setup('2026-11-30T02:59:59.999Z');
    const beforeDates = (await before.list('archived')).items.map((item) =>
      item.occurrence.scheduledOn.toString(),
    );
    expect(beforeDates).toEqual(['2026-11-25', '2026-11-26']);

    const exact = setup('2026-11-30T03:00:00.000Z');
    const page = await exact.list('archived');
    expect(
      page.items.map((item) => item.occurrence.scheduledOn.toString()),
    ).toEqual(['2026-11-25', '2026-11-26', '2026-11-27']);
    expect(page.items.every((item) => item.status === 'expired')).toBe(true);
    // Obligations are never archived by time.
    expect(page.items.every((item) => !item.occurrence.mandatory)).toBe(true);
  });
});

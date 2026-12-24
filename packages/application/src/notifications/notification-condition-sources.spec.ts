import {
  CivilDate,
  Currency,
  ForecastEvent,
  ForecastOccurrenceResolution,
  Money,
  RecurrenceRule,
  resolveCurrentOccurrence,
  type ForecastWindow,
  type Goal,
  type RecurrenceTerms,
} from '@seshat/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import { MemoryOccurrenceStore } from '../forecasts/forecast-occurrence-test-store.js';
import {
  GoalDeadlineConditionSource,
  NegativeBalanceConditionSource,
  ObligationConditionSource,
  type NotificationCondition,
} from './notification-condition-sources.js';

const ownerId = 'owner-id';
const ruleId = '00000000-0000-4000-8000-0000000000e1';
const eventId = '00000000-0000-4000-8000-0000000000e4';
const brl = Currency.create('BRL', 2);
const d = (value: string): CivilDate => CivilDate.parse(value);
const registration = new Date('2026-01-01T12:00:00.000Z');

const terms: RecurrenceTerms = {
  accountId: null,
  amount: Money.fromDecimal('80.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  customUnit: null,
  description: 'Obrigação fictícia',
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  kind: 'expense',
  mandatory: true,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: null,
  subcategoryId: null,
};

const ruleOf = (
  startOn: string,
  changes: Partial<RecurrenceTerms> = {},
): RecurrenceRule =>
  RecurrenceRule.create({
    createdAt: registration,
    id: ruleId,
    ownerId,
    startOn: d(startOn),
    terms: { ...terms, ...changes },
    timeZone: 'America/Sao_Paulo',
  });

const eventOf = (on: string): ForecastEvent =>
  ForecastEvent.create({
    createdAt: registration,
    due: { at: null, on: d(on) },
    id: eventId,
    ownerId,
    terms: {
      accountId: null,
      amount: Money.fromDecimal('5.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      description: 'Evento fictício',
      kind: 'expense',
      mandatory: true,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
    today: d('2026-01-01'),
  });

const inside = (on: CivilDate, window: ForecastWindow): boolean =>
  on.compare(window.from) >= 0 && on.compare(window.toExclusive) < 0;

describe('ObligationConditionSource', () => {
  let rule: RecurrenceRule | null;
  /** The projection leaves out the rules that ended before the window. */
  let projected: boolean;
  let event: ForecastEvent | null;
  let store: MemoryOccurrenceStore;

  beforeEach(() => {
    rule = null;
    projected = true;
    event = null;
    store = new MemoryOccurrenceStore();
  });

  const source = (now: string): ObligationConditionSource =>
    new ObligationConditionSource(
      {
        findByIdForOwner: () => Promise.resolve(rule),
        listForProjection: () =>
          Promise.resolve(rule === null || !projected ? [] : [rule]),
      },
      store,
      {
        findByIdForOwner: () => Promise.resolve(event),
        listOverdueCandidates: (_owner, window) =>
          Promise.resolve(
            event?.due != null && inside(event.due.on, window) ? [event] : [],
          ),
      },
      { now: () => new Date(now) },
    );

  const names = async (now: string): Promise<readonly string[]> =>
    (await source(now).detect(ownerId)).conditions
      .map(({ referenceDate, source: from, trigger }) =>
        [
          trigger,
          from.kind === 'recurrence_occurrence'
            ? from.scheduledOn.toString()
            : from.kind,
          referenceDate.toString(),
        ].join(' '),
      )
      .sort();

  async function reschedule(scheduledOn: string, to: string): Promise<void> {
    if (rule === null) throw new Error('A rule is needed.');
    const occurrence = resolveCurrentOccurrence(rule, ruleId, d(scheduledOn));
    if (occurrence === null) throw new Error('Not an occurrence.');
    await store.decideAtomically(
      {
        key: 'synthetic',
        operation: 'test',
        ownerId,
        payload: {},
        requestedAt: registration,
      },
      {
        auditEvents: [],
        resolution: ForecastOccurrenceResolution.reschedule({
          createdAt: registration,
          id: '00000000-0000-4000-8000-0000000000f1',
          occurrence,
          on: d(to),
          ownerId,
        }),
        supersedes: null,
      },
      '{}',
    );
  }

  const recorded = (
    referenceDate: string,
    scheduledOn = referenceDate,
  ): NotificationCondition => ({
    referenceDate: d(referenceDate),
    source: {
      kind: 'recurrence_occurrence',
      ruleId,
      scheduledOn: d(scheduledOn),
    },
    trigger: 'obligation_due_soon',
  });

  it('names a moved occurrence by its original date', async () => {
    rule = ruleOf('2026-12-10');
    const now = '2026-12-09T15:00:00.000Z';
    expect(await names(now)).toEqual([
      'obligation_due_soon 2026-12-10 2026-12-10',
    ]);
    await reschedule('2026-12-10', '2026-12-12');
    expect(await names(now)).toEqual([
      'obligation_due_soon 2026-12-10 2026-12-12',
    ]);
    const check = (condition: NotificationCondition): Promise<string> =>
      source(now).check(ownerId, condition);
    await expect(check(recorded('2026-12-10'))).resolves.toBe('ended');
    await expect(check(recorded('2026-12-12', '2026-12-10'))).resolves.toBe(
      'holds',
    );
  });

  it('finds a date moved into the window by a rule that ended before it', async () => {
    rule = ruleOf('2026-01-10', { endOn: d('2026-01-31') });
    await reschedule('2026-01-10', '2026-12-10');
    projected = false;
    expect(await names('2026-12-09T15:00:00.000Z')).toEqual([
      'obligation_due_soon 2026-01-10 2026-12-10',
    ]);
  });

  it('detects what fell due up to exactly 90 days ago, and checks the older', async () => {
    event = eventOf('2026-06-10');
    // The day ends at 03:00Z of the 11th; 90 days later is 9 September.
    const atLimit = '2026-09-09T03:00:00.000Z';
    const past = '2026-09-09T03:00:00.001Z';
    expect(await names(atLimit)).toEqual([
      'obligation_overdue forecast_event 2026-06-10',
    ]);
    expect(await names(past)).toEqual([]);
    await expect(
      source(past).check(ownerId, {
        referenceDate: d('2026-06-10'),
        source: { eventId, kind: 'forecast_event' },
        trigger: 'obligation_overdue',
      }),
    ).resolves.toBe('holds');
  });

  it('finds each date of a daily rule once over the whole window', async () => {
    rule = ruleOf('2026-01-01', { frequency: 'daily' });
    const found = await names('2026-12-09T15:00:00.000Z');
    expect(new Set(found).size).toBe(found.length);
    // 10 September is due on the 11th at 03:00Z, less than 90 days ago.
    const overdue = found.filter((name) => name.includes('overdue'));
    expect(overdue).toHaveLength(90);
    expect(overdue[0]).toContain('2026-09-10');
    expect(found.filter((name) => name.includes('due_soon'))).toHaveLength(4);
  });

  /** The overdue dates that give a notice, by original and current date. */
  const notifying = async (now: string): Promise<readonly string[]> =>
    (await source(now).detect(ownerId)).conditions
      .filter(
        ({ silent, trigger }) =>
          trigger === 'obligation_overdue' && silent !== true,
      )
      .map(({ referenceDate, source: from }) =>
        [
          from.kind === 'recurrence_occurrence'
            ? from.scheduledOn.toString()
            : from.kind,
          referenceDate.toString(),
        ].join(' '),
      )
      .sort();

  it('notifies only the latest overdue date of a rule, and every event', async () => {
    rule = ruleOf('2026-10-05');
    event = eventOf('2026-10-20');
    const now = '2026-12-09T15:00:00.000Z';
    expect(await names(now)).toEqual([
      'obligation_overdue 2026-10-05 2026-10-05',
      'obligation_overdue 2026-11-05 2026-11-05',
      'obligation_overdue 2026-12-05 2026-12-05',
      'obligation_overdue forecast_event 2026-10-20',
    ]);
    expect(await notifying(now)).toEqual([
      '2026-12-05 2026-12-05',
      'forecast_event 2026-10-20',
    ]);
  });

  it('compares every date of the window, and leaves the coming ones alone', async () => {
    rule = ruleOf('2026-01-01', { frequency: 'daily' });
    const now = '2026-12-09T15:00:00.000Z';
    expect(await notifying(now)).toEqual(['2026-12-08 2026-12-08']);
    const { conditions } = await source(now).detect(ownerId);
    const soon = conditions.filter(
      ({ trigger }) => trigger === 'obligation_due_soon',
    );
    expect(soon).toHaveLength(4);
    expect(soon.every(({ silent }) => silent === undefined)).toBe(true);
  });

  it('compares the current dates, and both of two equal ones notify', async () => {
    rule = ruleOf('2026-10-05');
    const now = '2026-12-09T15:00:00.000Z';
    await reschedule('2026-10-05', '2026-12-05');
    expect(await notifying(now)).toEqual([
      '2026-10-05 2026-12-05',
      '2026-12-05 2026-12-05',
    ]);
  });

  it('gives the notice to an older date moved after the others', async () => {
    rule = ruleOf('2026-10-05');
    await reschedule('2026-10-05', '2026-12-07');
    expect(await notifying('2026-12-09T15:00:00.000Z')).toEqual([
      '2026-10-05 2026-12-07',
    ]);
  });

  it('does not know about a rule or an event in the trash', async () => {
    rule = { lifecycle: 'trashed' } as RecurrenceRule;
    event = { lifecycle: 'trashed' } as ForecastEvent;
    const trashed = source('2026-12-09T15:00:00.000Z');
    await expect(trashed.check(ownerId, recorded('2026-12-10'))).resolves.toBe(
      'unknown',
    );
    await expect(
      trashed.check(ownerId, {
        referenceDate: d('2026-12-10'),
        source: { eventId, kind: 'forecast_event' },
        trigger: 'obligation_due_soon',
      }),
    ).resolves.toBe('unknown');
  });

  it('refuses a step it cannot read whole', async () => {
    rule = ruleOf('2026-12-10');
    store.listActiveReschedules = (_owner, _window, limit) =>
      Promise.resolve(
        Array.from({ length: limit + 1 }, () => ({
          rescheduledOn: d('2026-12-10'),
          ruleId,
          scheduledOn: d('2026-12-10'),
        })),
      );
    await expect(names('2026-12-09T15:00:00.000Z')).rejects.toThrow();
  });

  it('ends a date whose rule was eliminated', async () => {
    await expect(
      source('2026-12-09T15:00:00.000Z').check(ownerId, recorded('2026-12-10')),
    ).resolves.toBe('ended');
  });
});

describe('NegativeBalanceConditionSource', () => {
  it('reports an account it cannot read and still sees the others', async () => {
    const accounts = ['a', 'b', 'c'].map((id) => ({ id, lifecycle: 'active' }));
    const source = new NegativeBalanceConditionSource(
      {
        findByIdForOwner: () => Promise.resolve(null),
        listForOwner: () => Promise.resolve(accounts as never),
      },
      {
        execute: (id) =>
          id === 'b'
            ? Promise.reject(new Error('synthetic'))
            : Promise.resolve(Money.fromMinorUnits(id === 'a' ? 0n : -1n, brl)),
      },
      { today: () => Promise.resolve(d('2026-12-24')) },
    );
    await expect(source.detect(ownerId)).resolves.toEqual({
      conditions: [
        {
          referenceDate: d('2026-12-24'),
          source: { accountId: 'c', kind: 'account' },
          trigger: 'balance_negative',
        },
      ],
      failed: 1,
    });
  });
});

describe('GoalDeadlineConditionSource', () => {
  const goal = { deadline: d('2026-12-27'), id: 'goal' } as Goal;
  const recorded: NotificationCondition = {
    referenceDate: d('2026-12-27'),
    source: { goalId: 'goal', kind: 'goal' },
    trigger: 'goal_deadline_soon',
  };
  const source = (
    status: string,
    found: Goal | null = goal,
  ): GoalDeadlineConditionSource =>
    new GoalDeadlineConditionSource(
      {
        findByIdForOwner: () => Promise.resolve(found),
        listActiveIdsWithDeadlineBetween: () => Promise.resolve(['goal']),
      },
      { view: () => Promise.resolve({ progress: { status } } as never) },
      { today: () => Promise.resolve(d('2026-12-24')) },
    );

  it('neither records nor ends without a valid quote', async () => {
    const unavailable = source('indeterminate');
    await expect(unavailable.detect(ownerId)).resolves.toEqual({
      conditions: [],
      failed: 0,
    });
    await expect(unavailable.check(ownerId, recorded)).resolves.toBe('unknown');
    await expect(source('in-progress').detect(ownerId)).resolves.toEqual({
      conditions: [recorded],
      failed: 0,
    });
  });

  it('reports a goal it cannot restore and still sees the others', async () => {
    const goals = new GoalDeadlineConditionSource(
      {
        findByIdForOwner: (goalId) =>
          goalId === 'goal'
            ? Promise.resolve(goal)
            : Promise.reject(new Error('synthetic')),
        listActiveIdsWithDeadlineBetween: () =>
          Promise.resolve(['broken', 'goal']),
      },
      {
        view: () =>
          Promise.resolve({ progress: { status: 'in-progress' } } as never),
      },
      { today: () => Promise.resolve(d('2026-12-24')) },
    );
    await expect(goals.detect(ownerId)).resolves.toEqual({
      conditions: [recorded],
      failed: 1,
    });
  });

  it('ends for a new deadline or a missing goal, quote or not', async () => {
    const moved = { deadline: d('2026-12-26'), id: 'goal' } as Goal;
    for (const found of [moved, null])
      await expect(
        source('indeterminate', found).check(ownerId, recorded),
      ).resolves.toBe('ended');
  });
});

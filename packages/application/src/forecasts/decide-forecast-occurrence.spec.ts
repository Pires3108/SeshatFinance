import {
  Account,
  AccountType,
  CivilDate,
  Currency,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  InvalidRescheduleDateError,
  Money,
  RecurrenceRule,
  type RecurrenceTerms,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { ForecastCalendar } from './forecast-calendar.js';
import { MemoryOccurrenceStore } from './forecast-occurrence-test-store.js';
import {
  DiscardForecastOccurrenceUseCase,
  ForecastOccurrenceNotDecidedError,
  ForecastOccurrenceNotRecurrenceError,
  ReopenForecastOccurrenceUseCase,
  RescheduledOccurrenceSource,
  RescheduleForecastOccurrenceUseCase,
} from './decide-forecast-occurrence.js';
import {
  ListForecastOccurrencesUseCase,
  RecurrenceForecastSource,
} from './list-forecast-occurrences.js';
import {
  ConfirmForecastOccurrenceUseCase,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ForecastOccurrenceNotFoundError,
  ForecastRealizationVersionConflictError,
  GetForecastOccurrenceUseCase,
} from './realize-forecast-occurrence.js';

const ownerId = 'owner-id';
const otherId = 'other-id';
const ruleId = '00000000-0000-4000-8000-0000000000d1';
const brl = Currency.create('BRL', 2);
/** 2026-11-30 12:00 in São Paulo. */
const now = new Date('2026-11-30T15:00:00.000Z');
const keys = [
  '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b01',
  '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b02',
  '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b03',
  '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b04',
] as const;

const terms: RecurrenceTerms = {
  accountId: 'account-id',
  amount: Money.fromDecimal('120.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  customUnit: null,
  description: 'Internet',
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  kind: 'expense',
  mandatory: true,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: null,
  subcategoryId: null,
};

const rule = RecurrenceRule.create({
  createdAt: new Date('2026-01-01T12:00:00.000Z'),
  id: ruleId,
  ownerId,
  startOn: CivilDate.parse('2026-06-10'),
  terms,
  timeZone: 'America/Sao_Paulo',
});
/** Overdue obligation, months before today. */
const overdueId = encodeRecurrenceOccurrenceId(
  ruleId,
  1,
  CivilDate.parse('2026-09-10'),
);
/** Inside the horizon. */
const upcomingId = encodeRecurrenceOccurrenceId(
  ruleId,
  1,
  CivilDate.parse('2026-12-10'),
);

function setup(): {
  store: MemoryOccurrenceStore;
  discard: DiscardForecastOccurrenceUseCase;
  reschedule: RescheduleForecastOccurrenceUseCase;
  reopen: ReopenForecastOccurrenceUseCase;
  confirm: ConfirmForecastOccurrenceUseCase;
  get: GetForecastOccurrenceUseCase;
  list: ListForecastOccurrencesUseCase;
} {
  let next = 0;
  const ids = {
    generate: (): string =>
      `00000000-0000-4000-8000-${String((next += 1)).padStart(12, '0')}`,
  };
  const clock = { now: (): Date => new Date(now.getTime()) };
  const rules = {
    findByIdForOwner: (id: string, owner: string) =>
      Promise.resolve(id === ruleId && owner === ownerId ? rule : null),
  };
  const locator = new ForecastOccurrenceLocator(rules, {
    findByIdForOwner: () => Promise.resolve(null),
  });
  const store = new MemoryOccurrenceStore();
  const calendar = new ForecastCalendar(
    { findById: () => Promise.resolve(null) },
    clock,
  );
  const account = Account.create({
    color: null,
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    description: null,
    icon: null,
    id: 'account-id',
    initialBalance: Money.fromDecimal('0', brl),
    institution: null,
    name: 'Conta',
    ownerId,
    type: AccountType.create('checking'),
  });
  return {
    confirm: new ConfirmForecastOccurrenceUseCase(
      locator,
      store,
      {
        accounts: {
          findByIdForOwner: (id: string, owner: string) =>
            Promise.resolve(
              id === 'account-id' && owner === ownerId ? account : null,
            ),
        },
        categories: { findByIdForOwner: () => Promise.resolve(null) },
        costCenters: { findByIdForOwner: () => Promise.resolve(null) },
        counterparties: { findByIdForOwner: () => Promise.resolve(null) },
      },
      calendar,
      clock,
      ids,
    ),
    discard: new DiscardForecastOccurrenceUseCase(locator, store, clock, ids),
    get: new GetForecastOccurrenceUseCase(locator, store),
    list: new ListForecastOccurrencesUseCase(
      [
        new RecurrenceForecastSource({
          listForProjection: () => Promise.resolve([rule]),
        }),
      ],
      calendar,
      store,
      new RescheduledOccurrenceSource(store, rules),
    ),
    reopen: new ReopenForecastOccurrenceUseCase(store, clock, ids, locator),
    reschedule: new RescheduleForecastOccurrenceUseCase(
      locator,
      store,
      calendar,
      clock,
      ids,
    ),
    store,
  };
}

const datesOf = async (
  list: ListForecastOccurrencesUseCase,
): Promise<string[]> =>
  (await list.execute({ actorId: ownerId })).occurrences.map(
    (item) => `${item.scheduledOn.toString()} ${item.id}`,
  );

describe('DiscardForecastOccurrenceUseCase (US-063)', () => {
  it('discards an overdue obligation without a transaction, idempotently', async () => {
    const { discard, get, store } = setup();
    const command = {
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: overdueId,
    };
    const view = await discard.execute(command);
    expect(view.state).toBe('discarded');
    expect(view.occurrence.id).toBe(overdueId);
    expect(view.resolution?.version).toBe(1);
    expect(store.transactions).toHaveLength(0);
    expect(store.decisions).toHaveLength(1);
    expect(
      store.decisions[0]?.auditEvents.map((item) => item.toSnapshot().action),
    ).toEqual(['created']);

    // A lost response: the same key returns the same decision.
    expect(await discard.execute(command)).toEqual(view);
    expect(store.decisions).toHaveLength(1);

    const read = await get.execute({
      actorId: ownerId,
      occurrenceId: overdueId,
    });
    expect(read.state).toBe('discarded');
    await expect(
      discard.execute({ ...command, idempotencyKey: keys[1] }),
    ).rejects.toThrow(ForecastOccurrenceAlreadyResolvedError);
  });

  it('removes an upcoming occurrence from the projection; undo brings it back', async () => {
    const { discard, list, reopen } = setup();
    const before = await datesOf(list);
    expect(before).toContain(`2026-12-10 ${upcomingId}`);
    const view = await discard.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: upcomingId,
    });
    expect(await datesOf(list)).not.toContain(`2026-12-10 ${upcomingId}`);

    await expect(
      reopen.execute({
        actorId: ownerId,
        expectedVersion: 7,
        occurrenceId: upcomingId,
        state: 'discarded',
      }),
    ).rejects.toThrow(ForecastRealizationVersionConflictError);
    await expect(
      reopen.execute({
        actorId: ownerId,
        expectedVersion: view.resolution?.version ?? 0,
        occurrenceId: upcomingId,
        state: 'rescheduled',
      }),
    ).rejects.toThrow(ForecastOccurrenceNotDecidedError);
    const reopened = await reopen.execute({
      actorId: ownerId,
      expectedVersion: view.resolution?.version ?? 0,
      occurrenceId: upcomingId,
      state: 'discarded',
    });
    expect(reopened.state).toBe('projected');
    expect(reopened.occurrence.scheduledOn.toString()).toBe('2026-12-10');
    expect(await datesOf(list)).toEqual(before);
  });

  it('refuses another holder, a non-occurrence and an event occurrence', async () => {
    const { discard, store } = setup();
    await expect(
      discard.execute({
        actorId: otherId,
        idempotencyKey: keys[0],
        occurrenceId: overdueId,
      }),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      discard.execute({
        actorId: ownerId,
        idempotencyKey: keys[1],
        occurrenceId: encodeRecurrenceOccurrenceId(
          ruleId,
          1,
          CivilDate.parse('2026-09-11'),
        ),
      }),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      discard.execute({
        actorId: ownerId,
        idempotencyKey: keys[2],
        occurrenceId: encodeEventOccurrenceId(ruleId),
      }),
    ).rejects.toThrow(ForecastOccurrenceNotRecurrenceError);
    expect(store.decisions).toHaveLength(0);
  });
});

describe('RescheduleForecastOccurrenceUseCase (US-063)', () => {
  it('moves an overdue obligation to a new date with the same id, confirmable once there', async () => {
    const { confirm, get, list, reschedule, store } = setup();
    const view = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: overdueId,
      on: '2026-12-20',
    });
    expect(view.state).toBe('rescheduled');
    expect(view.occurrence.id).toBe(overdueId);
    expect(view.occurrence.scheduledOn.toString()).toBe('2026-12-20');
    expect(store.transactions).toHaveLength(0);
    expect(await datesOf(list)).toContain(`2026-12-20 ${overdueId}`);

    const read = await get.execute({
      actorId: ownerId,
      occurrenceId: overdueId,
    });
    expect(read.state).toBe('rescheduled');
    expect(read.occurrence.scheduledOn.toString()).toBe('2026-12-20');

    const confirmed = await confirm.execute({
      accountId: 'account-id',
      actorId: ownerId,
      amount: '120.00',
      idempotencyKey: keys[1],
      occurredOn: '2026-11-30',
      occurrenceId: overdueId,
    });
    expect(confirmed.state).toBe('confirmed');
    expect(confirmed.occurrence.scheduledOn.toString()).toBe('2026-12-20');
    expect(store.transactions).toHaveLength(1);
    expect(await datesOf(list)).not.toContain(`2026-12-20 ${overdueId}`);
    await expect(
      confirm.execute({
        accountId: 'account-id',
        actorId: ownerId,
        amount: '120.00',
        idempotencyKey: keys[2],
        occurredOn: '2026-11-30',
        occurrenceId: overdueId,
      }),
    ).rejects.toThrow(ForecastOccurrenceAlreadyResolvedError);
    expect(store.transactions).toHaveLength(1);
  });

  it('reschedules again, replacing the previous reschedule', async () => {
    const { list, reschedule, store } = setup();
    await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: upcomingId,
      on: '2026-12-20',
    });
    const again = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[1],
      occurrenceId: upcomingId,
      on: '2027-01-05',
    });
    expect(again.occurrence.scheduledOn.toString()).toBe('2027-01-05');
    const listed = await datesOf(list);
    expect(listed).toContain(`2027-01-05 ${upcomingId}`);
    expect(listed.filter((item) => item.endsWith(upcomingId))).toHaveLength(1);
    expect(store.decisions[1]?.supersedes?.isActive).toBe(false);
    expect(
      store.decisions[1]?.auditEvents.map((item) => item.toSnapshot().action),
    ).toEqual(['updated', 'created']);
  });

  it.each(['2026-11-29', '2027-11-30'])(
    'refuses %s: before today or at today + 12 months',
    async (on) => {
      const { reschedule, store } = setup();
      await expect(
        reschedule.execute({
          actorId: ownerId,
          idempotencyKey: keys[0],
          occurrenceId: overdueId,
          on,
        }),
      ).rejects.toThrow(InvalidRescheduleDateError);
      expect(store.decisions).toHaveLength(0);
    },
  );

  it('accepts today and the last day of the horizon', async () => {
    const { reschedule } = setup();
    const today = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: overdueId,
      on: '2026-11-30',
    });
    expect(today.occurrence.scheduledOn.toString()).toBe('2026-11-30');
    const last = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[1],
      occurrenceId: upcomingId,
      on: '2027-11-29',
    });
    expect(last.occurrence.scheduledOn.toString()).toBe('2027-11-29');
  });

  it('undo returns the occurrence to its original date', async () => {
    const { list, reopen, reschedule } = setup();
    const view = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: upcomingId,
      on: '2027-01-05',
    });
    const reopened = await reopen.execute({
      actorId: ownerId,
      expectedVersion: view.resolution?.version ?? 0,
      occurrenceId: upcomingId,
      state: 'rescheduled',
    });
    expect(reopened.occurrence.scheduledOn.toString()).toBe('2026-12-10');
    const listed = await datesOf(list);
    expect(listed).toContain(`2026-12-10 ${upcomingId}`);
    expect(listed).not.toContain(`2027-01-05 ${upcomingId}`);
  });

  it('undoing a replacement brings the replaced reschedule back (US-063)', async () => {
    const { discard, get, list, reopen, reschedule, store } = setup();
    await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: upcomingId,
      on: '2026-12-20',
    });
    const again = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[1],
      occurrenceId: upcomingId,
      on: '2027-01-05',
    });
    const back = await reopen.execute({
      actorId: ownerId,
      expectedVersion: again.resolution?.version ?? 0,
      occurrenceId: upcomingId,
      state: 'rescheduled',
    });
    expect(back.state).toBe('rescheduled');
    expect(back.occurrence.scheduledOn.toString()).toBe('2026-12-20');
    const discarded = await discard.execute({
      actorId: ownerId,
      idempotencyKey: keys[2],
      occurrenceId: upcomingId,
    });
    const undone = await reopen.execute({
      actorId: ownerId,
      expectedVersion: discarded.resolution?.version ?? 0,
      occurrenceId: upcomingId,
      state: 'discarded',
    });
    expect(undone.state).toBe('rescheduled');
    expect(undone.occurrence.scheduledOn.toString()).toBe('2026-12-20');
    expect(
      (await get.execute({ actorId: ownerId, occurrenceId: upcomingId })).state,
    ).toBe('rescheduled');
    const listed = await datesOf(list);
    expect(listed.filter((item) => item.endsWith(upcomingId))).toEqual([
      `2026-12-20 ${upcomingId}`,
    ]);
    expect(store.reopened.at(-1)?.auditEvents).toHaveLength(2);
  });

  it('answers with the kept copy when the date no longer occurs', async () => {
    const { reschedule, store } = setup();
    await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[0],
      occurrenceId: upcomingId,
      on: '2026-12-20',
    });
    const again = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: keys[1],
      occurrenceId: upcomingId,
      on: '2027-01-05',
    });
    const reopen = new ReopenForecastOccurrenceUseCase(
      store,
      { now: (): Date => now },
      { generate: (): string => '00000000-0000-4000-8000-0000000000f9' },
      { locateCurrent: () => Promise.resolve(null) },
    );
    const back = await reopen.execute({
      actorId: ownerId,
      expectedVersion: again.resolution?.version ?? 0,
      occurrenceId: upcomingId,
      state: 'rescheduled',
    });
    expect(back.state).toBe('rescheduled');
    expect(back.occurrence.scheduledOn.toString()).toBe('2026-12-20');
  });
});

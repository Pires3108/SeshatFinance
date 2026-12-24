import {
  CivilDate,
  encodeNotificationSource,
  type NotificationConditionState,
  type NotificationType,
} from '@seshat/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import type {
  ClearNotificationMarkCommand,
  RecordNotificationTriggerCommand,
} from './deliver-notification.js';
import {
  EvaluateAllNotificationTriggersUseCase,
  EvaluateNotificationTriggersUseCase,
  type NotificationEvaluationLimits,
  type OpenNotificationMark,
} from './evaluate-notification-triggers.js';
import type {
  DetectedNotificationCondition,
  NotificationCondition,
  NotificationConditionSource,
} from './notification-condition-sources.js';

const ownerId = '018f2f6e-7c1a-4b3e-9f00-0000000000aa';
const middle = '80000000-0000-4000-8000-000000000000';
const id = (value: number): string =>
  `${String(value).padStart(8, '0')}-0000-4000-8000-000000000000`;

const goal = (value: number, on = '2026-12-27'): NotificationCondition => ({
  referenceDate: CivilDate.parse(on),
  source: { goalId: id(value), kind: 'goal' },
  trigger: 'goal_deadline_soon',
});
const negative = (value: number, on: string): NotificationCondition => ({
  referenceDate: CivilDate.parse(on),
  source: { accountId: id(value), kind: 'account' },
  trigger: 'balance_negative',
});
const overdue = (
  rule: number,
  on: string,
  silent = false,
): DetectedNotificationCondition => {
  const condition: NotificationCondition = {
    referenceDate: CivilDate.parse(on),
    source: {
      kind: 'recurrence_occurrence',
      ruleId: id(rule),
      scheduledOn: CivilDate.parse(on),
    },
    trigger: 'obligation_overdue',
  };
  return silent ? { ...condition, silent: true } : condition;
};
const nameOf = ({
  referenceDate,
  source,
}: Pick<NotificationCondition, 'source'> &
  Readonly<{ referenceDate?: CivilDate }>): string =>
  `${encodeNotificationSource(source).sourceId.slice(0, 8)} ${String(referenceDate)}`;

/** One type of condition whose records the test sets by hand. */
class FakeSource implements NotificationConditionSource {
  public holding: DetectedNotificationCondition[] = [];
  public failed = 0;
  public broken = false;
  public readonly states = new Map<string, NotificationConditionState>();
  public readonly checked: string[] = [];

  public constructor(public readonly type: NotificationType) {}

  public detect(): ReturnType<NotificationConditionSource['detect']> {
    return this.broken
      ? Promise.reject(new Error('synthetic'))
      : Promise.resolve({ conditions: this.holding, failed: this.failed });
  }

  public check(
    _ownerId: string,
    condition: NotificationCondition,
  ): Promise<NotificationConditionState> {
    this.checked.push(nameOf(condition));
    const state = this.states.get(nameOf(condition));
    return state === undefined
      ? Promise.reject(new Error('synthetic'))
      : Promise.resolve(state);
  }
}

describe('EvaluateNotificationTriggersUseCase', () => {
  let goals: FakeSource;
  let balances: FakeSource;
  let obligations: FakeSource;
  let open: OpenNotificationMark[];
  let launch: NotificationType[];
  let failedRuns: NotificationType[];
  let lookups: number;
  let refused: string | null;
  let recorded: RecordNotificationTriggerCommand[];
  let cleared: ClearNotificationMarkCommand[];

  beforeEach(() => {
    goals = new FakeSource('goal');
    balances = new FakeSource('negative_balance');
    obligations = new FakeSource('obligation');
    open = [];
    launch = [];
    failedRuns = [];
    lookups = 0;
    refused = null;
    recorded = [];
    cleared = [];
  });

  function run(
    limits: Partial<NotificationEvaluationLimits> = {},
    shouldStop?: () => boolean,
  ): ReturnType<EvaluateNotificationTriggersUseCase['execute']> {
    return new EvaluateNotificationTriggersUseCase(
      {
        completeLaunch: (_owner, type) => {
          launch = launch.filter((item) => item !== type);
          return Promise.resolve();
        },
        listOpenMarksOf: (_owner, conditions) => {
          lookups += 1;
          return Promise.resolve(
            open.filter((mark) =>
              conditions.some((item) => nameOf(item) === nameOf(mark)),
            ),
          );
        },
        listPendingLaunches: () => Promise.resolve(launch),
        recordFailedLaunchRun: (_owner, type, limit) => {
          expect(limit).toBe(24);
          failedRuns.push(type);
          return Promise.resolve();
        },
        listOpenMarks: ({ after, limit, through }) =>
          Promise.resolve(
            open
              .filter(
                (mark) =>
                  (after === null || mark.id > after) &&
                  (through === null || mark.id <= through),
              )
              .sort((left, right) => (left.id < right.id ? -1 : 1))
              .slice(0, limit),
          ),
      },
      [balances, obligations, goals],
      {
        execute: (command) => {
          if (nameOf(command) === refused)
            return Promise.reject(new Error('synthetic'));
          recorded.push(command);
          return Promise.resolve({
            created: true,
            markId: 'mark',
            state: 'pending',
          });
        },
      },
      {
        execute: (command) => {
          cleared.push(command);
          return Promise.resolve({ ended: 1, removed: 0 });
        },
      },
      { generate: () => middle },
      { checkedMarks: 50, newMarks: 50, pageSize: 2, ...limits },
    ).execute(ownerId, shouldStop);
  }

  it('records only what holds and has no open mark', async () => {
    goals.holding = [goal(1), goal(2)];
    open = [{ ...goal(1), id: id(1) }];
    await expect(run()).resolves.toEqual({
      ended: 0,
      failures: {},
      recorded: 1,
    });
    expect(recorded).toEqual([{ ...goal(2), ownerId, silent: false }]);
    expect(goals.checked).toEqual([]);
  });

  it('ends a mark only when its own record says so', async () => {
    open = [1, 2, 3, 4].map((value) => ({ ...goal(value), id: id(value) }));
    goals.states.set(nameOf(goal(1)), 'ended');
    goals.states.set(nameOf(goal(2)), 'unknown');
    goals.states.set(nameOf(goal(3)), 'holds');
    // The fourth cannot be read.
    await expect(run()).resolves.toEqual({
      ended: 1,
      failures: { goal: 1 },
      recorded: 0,
    });
    expect(cleared).toEqual([{ ...goal(1), ownerId }]);
  });

  it('keeps the marks of a type that could not be read', async () => {
    goals.broken = true;
    open = [{ ...goal(1), id: id(1) }];
    balances.holding = [negative(5, '2026-12-24')];
    await expect(run()).resolves.toMatchObject({
      failures: { goal: 2 },
      recorded: 1,
    });
    expect(cleared).toEqual([]);
  });

  it('ends the old date and records the new one of the same source', async () => {
    open = [{ ...goal(1, '2026-12-25'), id: id(1) }];
    goals.holding = [goal(1, '2026-12-27')];
    goals.states.set(nameOf(goal(1, '2026-12-25')), 'ended');
    await run();
    expect(recorded.map(nameOf)).toEqual([nameOf(goal(1, '2026-12-27'))]);
    expect(cleared.map(nameOf)).toEqual([nameOf(goal(1, '2026-12-25'))]);
  });

  it('treats a negative balance as one episode on later days', async () => {
    open = [{ ...negative(1, '2026-12-20'), id: id(1) }];
    balances.holding = [negative(1, '2026-12-24')];
    await expect(run()).resolves.toMatchObject({ ended: 0, recorded: 0 });
    expect(balances.checked).toEqual([]);
  });

  it('reads every page, before and after its random start', async () => {
    const last = 'f0000000-0000-4000-8000-000000000000';
    open = [
      ...[1, 2, 3, 4, 5].map((value) => ({ ...goal(value), id: id(value) })),
      { ...goal(6), id: middle },
      { ...goal(7), id: last },
    ];
    for (const mark of open) goals.states.set(nameOf(mark), 'unknown');
    await run();
    expect([...goals.checked].sort()).toEqual(open.map(nameOf).sort());
  });

  it('stops at the limit of marks of one run', async () => {
    open = [1, 2, 3, 4, 5].map((value) => ({ ...goal(value), id: id(value) }));
    for (const mark of open) goals.states.set(nameOf(mark), 'unknown');
    await run({ checkedMarks: 3 });
    expect(goals.checked).toHaveLength(3);
  });

  it('writes nothing for a mark beyond those it read', async () => {
    open = [1, 2, 3, 4, 5].map((value) => ({ ...goal(value), id: id(value) }));
    goals.holding = [1, 2, 3, 4, 5, 6].map((value) => goal(value));
    await expect(run({ checkedMarks: 2 })).resolves.toMatchObject({
      recorded: 1,
    });
    expect(recorded.map(nameOf)).toEqual([nameOf(goal(6))]);
    // Four conditions were not read, in batches of two.
    expect(lookups).toBe(2);
  });

  it('creates a limited number of marks, whatever their types', async () => {
    balances.holding = [negative(1, '2026-12-24'), negative(2, '2026-12-24')];
    goals.holding = [goal(1), goal(2)];
    await expect(run({ newMarks: 3 })).resolves.toMatchObject({
      failures: {},
      recorded: 3,
    });
  });

  it('stops between two marks, to record or to check', async () => {
    goals.holding = [goal(1), goal(2)];
    await run({}, () => recorded.length >= 1);
    expect(recorded).toHaveLength(1);

    goals.holding = [];
    open = [1, 2, 3].map((value) => ({ ...goal(value), id: id(value) }));
    for (const mark of open) goals.states.set(nameOf(mark), 'unknown');
    await run({}, () => goals.checked.length >= 1);
    expect(goals.checked).toHaveLength(1);
  });

  describe('with several overdue dates of one recurrence', () => {
    const done = (): readonly string[] =>
      recorded.map(
        (command) =>
          `${nameOf(command)} ${command.silent === true ? 'silent' : 'notice'}`,
      );
    /** What the runs recorded is what the next one finds. */
    const keepMarks = (): void => {
      open = recorded.map(({ referenceDate, source, trigger }, index) => ({
        id: id(index + 1),
        referenceDate,
        source,
        trigger,
      }));
    };

    beforeEach(() => {
      obligations.holding = [
        overdue(1, '2026-12-03'),
        overdue(2, '2026-12-01'),
        overdue(1, '2026-12-01', true),
        overdue(1, '2026-12-02', true),
      ];
    });

    it('records the silent dates before any notice', async () => {
      await expect(run()).resolves.toMatchObject({ failures: {}, recorded: 4 });
      expect(done()).toEqual([
        '00000001 2026-12-01 silent',
        '00000001 2026-12-02 silent',
        '00000001 2026-12-03 notice',
        '00000002 2026-12-01 notice',
      ]);
    });

    const splits: readonly (readonly [
      name: string,
      limits: Partial<NotificationEvaluationLimits>,
      shouldStop: () => boolean,
    ])[] = [
      ['the limit', { newMarks: 2 }, (): boolean => false],
      ['a stop', {}, (): boolean => recorded.length >= 2],
    ];
    it.each(splits)(
      'gives the same result split by %s',
      async (_name, limits, stop) => {
        await run(limits, stop);
        expect(done()).toEqual([
          '00000001 2026-12-01 silent',
          '00000001 2026-12-02 silent',
        ]);
        keepMarks();
        await run();
        expect(done().slice(2)).toEqual([
          '00000001 2026-12-03 notice',
          '00000002 2026-12-01 notice',
        ]);
        keepMarks();
        await expect(run()).resolves.toMatchObject({ recorded: 0 });
      },
    );

    it('holds back only the notice of a rule whose silent date failed', async () => {
      refused = nameOf(overdue(1, '2026-12-01'));
      await expect(run()).resolves.toMatchObject({
        failures: { obligation: 1 },
        recorded: 2,
      });
      expect(done()).toEqual([
        '00000001 2026-12-02 silent',
        '00000002 2026-12-01 notice',
      ]);
      keepMarks();
      refused = null;
      await run();
      expect(done().slice(2)).toEqual([
        '00000001 2026-12-01 silent',
        '00000001 2026-12-03 notice',
      ]);
    });

    it('gives no late notice when the latest one is resolved', async () => {
      await run();
      keepMarks();
      // The second date is now the latest pending one.
      obligations.holding = [
        overdue(2, '2026-12-01'),
        overdue(1, '2026-12-01', true),
        overdue(1, '2026-12-02'),
      ];
      obligations.states.set(nameOf(overdue(1, '2026-12-03')), 'ended');
      await expect(run()).resolves.toMatchObject({ ended: 1, recorded: 0 });
    });

    it('notifies a date that falls due later', async () => {
      await run();
      keepMarks();
      obligations.holding = [
        overdue(2, '2026-12-01'),
        overdue(1, '2026-12-01', true),
        overdue(1, '2026-12-02', true),
        overdue(1, '2026-12-03', true),
        overdue(1, '2026-12-04'),
      ];
      await run();
      expect(done().slice(4)).toEqual(['00000001 2026-12-04 notice']);
    });
  });

  describe('at the launch', () => {
    beforeEach(() => {
      launch = ['negative_balance', 'goal'];
      goals.holding = [goal(1), goal(2)];
      balances.holding = [negative(1, '2026-12-24')];
    });

    it('records in silence and then leaves the launch', async () => {
      await run();
      expect(recorded.map(({ silent }) => silent)).toEqual([true, true, true]);
      expect(launch).toEqual([]);
      expect(failedRuns).toEqual([]);
    });

    it('is silent only for the types that are still in it', async () => {
      launch = ['goal'];
      await run();
      expect(recorded.map(({ silent, trigger }) => [trigger, silent])).toEqual([
        ['balance_negative', false],
        ['goal_deadline_soon', true],
        ['goal_deadline_soon', true],
      ]);
    });

    it.each([
      [
        'its type cannot be read',
        (): void => {
          goals.broken = true;
        },
      ],
      [
        'a record cannot be read',
        (): void => {
          goals.failed = 1;
        },
      ],
      [
        'a mark is refused',
        (): void => {
          refused = nameOf(goal(2));
        },
      ],
    ])('counts a failed run for one type while %s', async (_name, breakIt) => {
      breakIt();
      await run();
      expect(launch).toEqual(['goal']);
      expect(failedRuns).toEqual(['goal']);
    });

    it('goes on, without a failed run, when the limit or a stop interrupts', async () => {
      goals.failed = 1;
      await run({ newMarks: 2 });
      expect(recorded).toHaveLength(2);
      await run({}, () => recorded.length >= 3);
      expect(launch).toEqual(['goal']);
      expect(failedRuns).toEqual([]);
    });
  });
});

describe('EvaluateAllNotificationTriggersUseCase', () => {
  const users = ['a', 'b', 'c', 'd', 'e'];

  function all(
    execute: (owner: string) => Promise<{
      recorded: number;
      ended: number;
      failures: { goal?: number };
    }>,
  ): EvaluateAllNotificationTriggersUseCase {
    return new EvaluateAllNotificationTriggersUseCase(
      {
        listUserIds: (after, limit) =>
          Promise.resolve(
            users
              .filter((user) => after === null || user > after)
              .slice(0, limit),
          ),
      },
      { execute },
      2,
    );
  }

  it('visits every page once and goes past a user that fails', async () => {
    const seen: string[] = [];
    const result = await all((owner) => {
      seen.push(owner);
      return owner === 'b'
        ? Promise.reject(new Error('synthetic'))
        : Promise.resolve({ ended: 1, failures: { goal: 1 }, recorded: 2 });
    }).execute();
    expect(seen).toEqual(users);
    expect(result).toEqual({
      ended: 4,
      failures: { goal: 4, owner: 1 },
      owners: 5,
      recorded: 8,
    });
  });

  it('stops between users when asked', async () => {
    const seen: string[] = [];
    await all((owner) => {
      seen.push(owner);
      return Promise.resolve({ ended: 0, failures: {}, recorded: 0 });
    }).execute(() => seen.length >= 3);
    expect(seen).toEqual(['a', 'b', 'c']);
  });
});

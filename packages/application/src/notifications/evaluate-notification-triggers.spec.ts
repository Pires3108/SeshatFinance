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
  type OpenNotificationMark,
} from './evaluate-notification-triggers.js';
import type {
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
const nameOf = ({
  referenceDate,
  source,
}: Pick<NotificationCondition, 'source'> &
  Readonly<{ referenceDate?: CivilDate }>): string =>
  `${encodeNotificationSource(source).sourceId.slice(0, 8)} ${String(referenceDate)}`;

/** One type of condition whose records the test sets by hand. */
class FakeSource implements NotificationConditionSource {
  public holding: NotificationCondition[] = [];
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
  let open: OpenNotificationMark[];
  let launch: boolean;
  let refused: string | null;
  let recorded: RecordNotificationTriggerCommand[];
  let cleared: ClearNotificationMarkCommand[];

  beforeEach(() => {
    goals = new FakeSource('goal');
    balances = new FakeSource('negative_balance');
    open = [];
    launch = false;
    refused = null;
    recorded = [];
    cleared = [];
  });

  function run(
    limits: Readonly<{ marks: number; page: number }> = { marks: 50, page: 2 },
  ): ReturnType<EvaluateNotificationTriggersUseCase['execute']> {
    return new EvaluateNotificationTriggersUseCase(
      {
        completeLaunch: () => {
          launch = false;
          return Promise.resolve();
        },
        isLaunchPending: () => Promise.resolve(launch),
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
      [balances, goals],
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
      limits.marks,
      limits.page,
    ).execute(ownerId);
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
    await run({ marks: 3, page: 2 });
    expect(goals.checked).toHaveLength(3);
  });

  describe('at the launch', () => {
    beforeEach(() => {
      launch = true;
      goals.holding = [goal(1), goal(2)];
    });

    it('records in silence and then leaves the launch', async () => {
      await run();
      expect(recorded.map(({ silent }) => silent)).toEqual([true, true]);
      expect(launch).toBe(false);
    });

    it.each([
      [
        'a type cannot be read',
        (): void => {
          balances.broken = true;
        },
      ],
      [
        'a record cannot be read',
        (): void => {
          balances.failed = 1;
        },
      ],
      [
        'a mark is refused',
        (): void => {
          refused = nameOf(goal(2));
        },
      ],
    ])('stays in it while %s', async (_name, breakIt) => {
      breakIt();
      await run();
      expect(launch).toBe(true);
      expect(recorded.every(({ silent }) => silent === true)).toBe(true);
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

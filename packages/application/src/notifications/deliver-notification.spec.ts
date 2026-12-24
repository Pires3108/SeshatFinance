import { CivilDate, defaultNotificationPreferences } from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { JobFactory } from '../jobs/job-factory.js';
import {
  PurgeExpiredNotificationsUseCase,
  RecordNotificationTriggerUseCase,
  RecoverPendingNotificationsUseCase,
  type NotificationMarkWrite,
} from './deliver-notification.js';

const now = new Date('2026-12-22T12:00:00.000Z');
const clock = { now: (): Date => now };
const id = '018f2f6e-7c1a-4b3e-9f00-000000000001';
const markId = '018f2f6e-7c1a-4b3e-9f00-000000000002';

describe('RecordNotificationTriggerUseCase', () => {
  it.each([
    [true, undefined, 'pending'],
    [false, undefined, 'suppressed'],
    [true, true, 'suppressed'],
  ] as const)(
    'with the type on=%s and silent=%s builds a %s mark',
    async (goal, silent, state) => {
      const built: NotificationMarkWrite[] = [];
      const useCase = new RecordNotificationTriggerUseCase(
        {
          recordAtomically: (_key, build) => {
            const write = build({
              enabled: { ...defaultNotificationPreferences.enabled, goal },
              version: 1,
            });
            built.push(write);
            return Promise.resolve({
              created: true,
              markId: write.mark.id,
              state: write.mark.state,
            });
          },
        },
        new JobFactory(clock, { generate: () => id }),
        clock,
        { generate: () => markId },
      );

      await expect(
        useCase.execute({
          ownerId: id,
          referenceDate: CivilDate.parse('2026-12-25'),
          source: { goalId: id, kind: 'goal' },
          trigger: 'goal_deadline_soon',
          ...(silent === undefined ? {} : { silent }),
        }),
      ).resolves.toEqual({ created: true, markId, state });
      expect(built).toMatchObject([
        {
          deliveryJob:
            state === 'pending'
              ? {
                  dedupeKey: `mark:${markId}`,
                  kind: 'notification.deliver.v1',
                  ownerId: id,
                  payload: { markId },
                }
              : null,
          mark: { createdAt: now, state, type: 'goal' },
        },
      ]);
    },
  );
});

describe('PurgeExpiredNotificationsUseCase', () => {
  function purge(counts: readonly number[]): {
    calls: { cutoff: Date; limit: number }[];
    useCase: PurgeExpiredNotificationsUseCase;
  } {
    const calls: { cutoff: Date; limit: number }[] = [];
    return {
      calls,
      useCase: new PurgeExpiredNotificationsUseCase(
        {
          purgeAtomically: (cutoff, limit) => {
            calls.push({ cutoff, limit });
            return Promise.resolve(counts[calls.length - 1] ?? 0);
          },
        },
        clock,
        2,
        3,
      ),
    };
  }

  it('stops between two batches', async () => {
    const { calls, useCase } = purge([2, 2, 2]);
    await expect(useCase.execute(() => calls.length >= 1)).resolves.toEqual({
      deleted: 2,
      hasMore: true,
    });
  });

  it('repeats batches with the 90-day cutoff until one is not full', async () => {
    const { calls, useCase } = purge([2, 1]);
    await expect(useCase.execute()).resolves.toEqual({
      deleted: 3,
      hasMore: false,
    });
    expect(calls).toEqual([
      { cutoff: new Date('2026-09-23T12:00:00.000Z'), limit: 2 },
      { cutoff: new Date('2026-09-23T12:00:00.000Z'), limit: 2 },
    ]);
  });

  it('stops at the batch limit of one run', async () => {
    const { calls, useCase } = purge([2, 2, 2, 2]);
    await expect(useCase.execute()).resolves.toEqual({
      deleted: 6,
      hasMore: true,
    });
    expect(calls).toHaveLength(3);
  });
});

describe('RecoverPendingNotificationsUseCase', () => {
  it('stops between two deliveries', async () => {
    const delivered: string[] = [];
    const recovery = new RecoverPendingNotificationsUseCase(
      { listPendingMarkIds: () => Promise.resolve(['a', 'b', 'c']) },
      {
        execute: (mark) => {
          delivered.push(mark);
          return Promise.resolve('delivered');
        },
      },
      clock,
    );
    await recovery.execute(() => delivered.length >= 2);
    expect(delivered).toEqual(['a', 'b']);
  });

  it('delivers old marks in one bounded batch, past a failure', async () => {
    const queries: [Date, number][] = [];
    const useCase = new RecoverPendingNotificationsUseCase(
      {
        listPendingMarkIds: (until, limit) => {
          queries.push([until, limit]);
          return Promise.resolve(['failing', 'lost', 'just-delivered']);
        },
      },
      {
        execute: (mark) => {
          if (mark === 'failing') return Promise.reject(new Error('synthetic'));
          return Promise.resolve(
            mark === 'lost' ? 'delivered' : 'already_delivered',
          );
        },
      },
      clock,
    );
    await expect(useCase.execute()).resolves.toEqual({
      failed: 1,
      recovered: 1,
    });
    expect(queries).toEqual([[new Date('2026-12-22T11:00:00.000Z'), 100]]);
  });
});

import {
  CivilDate,
  defaultNotificationPreferences,
  type NotificationMark,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  ListStalePendingNotificationMarksUseCase,
  PurgeExpiredNotificationsUseCase,
  RecordNotificationTriggerUseCase,
} from './deliver-notification.js';

const now = new Date('2026-12-22T12:00:00.000Z');
const clock = { now: (): Date => now };
const id = '018f2f6e-7c1a-4b3e-9f00-000000000001';
const markId = '018f2f6e-7c1a-4b3e-9f00-000000000002';

describe('RecordNotificationTriggerUseCase', () => {
  it('builds the mark from the preferences read by the repository', async () => {
    const built: NotificationMark[] = [];
    const useCase = new RecordNotificationTriggerUseCase(
      {
        recordAtomically: (_key, build) => {
          const mark = build(defaultNotificationPreferences);
          built.push(mark);
          return Promise.resolve({
            created: true,
            markId: mark.id,
            state: mark.state,
          });
        },
      },
      clock,
      { generate: () => markId },
    );

    await expect(
      useCase.execute({
        ownerId: id,
        referenceDate: CivilDate.parse('2026-12-25'),
        source: { goalId: id, kind: 'goal' },
        trigger: 'goal_deadline_soon',
      }),
    ).resolves.toEqual({ created: true, markId, state: 'pending' });
    expect(built).toMatchObject([
      { createdAt: now, state: 'pending', type: 'goal' },
    ]);
  });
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

describe('ListStalePendingNotificationMarksUseCase', () => {
  it('looks only at marks old enough and is bounded', async () => {
    const calls: [Date, number][] = [];
    await new ListStalePendingNotificationMarksUseCase(
      {
        listPendingMarkIds: (until, limit) => {
          calls.push([until, limit]);
          return Promise.resolve([markId]);
        },
      },
      clock,
    ).execute();
    expect(calls).toEqual([[new Date('2026-12-22T11:00:00.000Z'), 100]]);
  });
});

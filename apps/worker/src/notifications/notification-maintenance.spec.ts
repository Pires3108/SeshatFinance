import { describe, expect, it } from 'vitest';

import {
  maintainNotifications,
  type NotificationMaintenanceEvent,
} from './notification-maintenance.js';

describe('maintainNotifications', () => {
  it('hands the stop request to both steps', async () => {
    const seen: unknown[] = [];
    const shouldStop = (): boolean => true;
    await maintainNotifications(
      {
        execute: (stop) => {
          seen.push(stop);
          return Promise.resolve({ failed: 0, recovered: 0 });
        },
      },
      {
        execute: (stop) => {
          seen.push(stop);
          return Promise.resolve({ deleted: 0, hasMore: true });
        },
      },
      (): void => undefined,
      shouldStop,
    );
    expect(seen).toEqual([shouldStop, shouldStop]);
  });

  it('purges even when the recovery fails, and still fails', async () => {
    const events: NotificationMaintenanceEvent[] = [];
    await expect(
      maintainNotifications(
        { execute: () => Promise.reject(new Error('synthetic')) },
        { execute: () => Promise.resolve({ deleted: 2, hasMore: false }) },
        (event): void => {
          events.push(event);
        },
      ),
    ).rejects.toThrow('synthetic');
    expect(events).toEqual([
      { action: 'notification_purge', deleted: 2, hasMore: false },
    ]);
  });
});

import { describe, expect, it } from 'vitest';

import {
  maintainNotifications,
  type NotificationMaintenanceEvent,
} from './notification-maintenance.js';

describe('maintainNotifications', () => {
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

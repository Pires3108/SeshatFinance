import type {
  NotificationPreferenceChange,
  NotificationPreferencesRepository,
} from '@seshat/application';
import {
  defaultNotificationPreferences,
  type NotificationPreferences,
} from '@seshat/domain';

import type { PrismaClient } from '../generated/prisma/client.js';
import {
  lockNotificationOwner,
  readNotificationPreferences,
} from './notification-preferences-store.js';

export class PrismaNotificationPreferencesRepository implements NotificationPreferencesRepository {
  public constructor(private readonly client: PrismaClient) {}

  public findForOwner(ownerId: string): Promise<NotificationPreferences> {
    return readNotificationPreferences(this.client, ownerId);
  }

  public async saveAtomically(
    ownerId: string,
    next: NotificationPreferences,
    changes: readonly NotificationPreferenceChange[],
  ): Promise<boolean> {
    const [change] = changes;
    if (change === undefined) return true;
    const data = {
      cardInvoice: next.enabled.card_invoice,
      goal: next.enabled.goal,
      negativeBalance: next.enabled.negative_balance,
      obligation: next.enabled.obligation,
      updatedAt: change.changedAt,
      version: next.version,
    };
    return this.client.$transaction(async (client) => {
      await lockNotificationOwner(client, ownerId);
      const expectedVersion = next.version - 1;
      const { count } =
        expectedVersion === defaultNotificationPreferences.version
          ? await client.notificationPreferences.createMany({
              data: [{ ownerId, ...data }],
              skipDuplicates: true,
            })
          : await client.notificationPreferences.updateMany({
              data,
              where: { ownerId, version: expectedVersion },
            });
      if (count === 0) return false;
      await client.notificationPreferenceChange.createMany({
        data: [...changes],
      });
      return true;
    });
  }
}

import type { NotificationPreferences } from '@seshat/domain';
import { defaultNotificationPreferences } from '@seshat/domain';

import type { Prisma } from '../generated/prisma/client.js';

/**
 * Serializes an owner's triggers and preference changes until the end of the
 * transaction. An advisory lock is needed because the default preferences
 * have no row to lock. Take it before any other read, under Read Committed.
 */
export async function lockNotificationOwner(
  client: Prisma.TransactionClient,
  ownerId: string,
): Promise<void> {
  await client.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${ownerId}), 86)::text`;
}

export async function readNotificationPreferences(
  client: Prisma.TransactionClient,
  ownerId: string,
): Promise<NotificationPreferences> {
  const row = await client.notificationPreferences.findUnique({
    where: { ownerId },
  });
  if (row === null) return defaultNotificationPreferences;
  return {
    enabled: {
      card_invoice: row.cardInvoice,
      goal: row.goal,
      negative_balance: row.negativeBalance,
      obligation: row.obligation,
    },
    version: row.version,
  };
}

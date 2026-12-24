import {
  NOTIFICATION_DELIVERY_TRANSACTION_LIMITS,
  type ClearedNotificationMarks,
  type ClearNotificationMarkCommand,
  type NotificationCenterRepository,
  type NotificationCondition,
  type NotificationCursor,
  type NotificationDeliveryRepository,
  type NotificationDeliveryResult,
  type NotificationMarkWrite,
  type NotificationTriggerRepository,
  type OpenNotificationMark,
  type RecordedNotificationMark,
} from '@seshat/application';
import {
  CivilDate,
  decodeNotificationSource,
  encodeNotificationSource,
  isEpisodicTrigger,
  notificationMarkStates,
  notificationTriggers,
  notificationTypeOf,
  notificationTypes,
  type Notification,
  type NotificationMark,
  type NotificationMarkKey,
  type NotificationMarkState,
  type NotificationPreferences,
  type NotificationTrigger,
  type NotificationType,
} from '@seshat/domain';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { enqueueBackgroundJob } from '../jobs/enqueue-background-job.js';
import {
  lockNotificationOwner,
  readNotificationPreferences,
} from './notification-preferences-store.js';

type NotificationRow = NonNullable<
  Awaited<ReturnType<PrismaClient['notification']['findFirst']>>
>;

/**
 * Every write runs under Read Committed and relies on the unique keys, on
 * conditional updates and on row locks, so none needs a serialization retry.
 */
export class PrismaNotificationRepository
  implements
    NotificationDeliveryRepository,
    NotificationTriggerRepository,
    NotificationCenterRepository
{
  public constructor(private readonly client: PrismaClient) {}

  public recordAtomically(
    key: NotificationMarkKey,
    build: (preferences: NotificationPreferences) => NotificationMarkWrite,
  ): Promise<RecordedNotificationMark> {
    return this.client.$transaction(async (client) => {
      await lockNotificationOwner(client, key.ownerId);
      const { deliveryJob, mark } = build(
        await readNotificationPreferences(client, key.ownerId),
      );
      const recorded = await findRecorded(client, mark);
      if (recorded !== null) return { ...recorded, created: false };
      await client.notificationMark.create({
        data: {
          ...sourceKey(mark),
          createdAt: mark.createdAt,
          id: mark.id,
          referenceDate: toDate(mark.referenceDate),
          state: mark.state,
          type: mark.type,
        },
      });
      if (deliveryJob !== null) await enqueueBackgroundJob(client, deliveryJob);
      return { created: true, markId: mark.id, state: mark.state };
    });
  }

  public deliverAtomically(
    markId: string,
    notificationId: string,
    deliveredAt: Date,
  ): Promise<NotificationDeliveryResult> {
    return this.client.$transaction(
      async (client) => {
        // A concurrent delivery waits here and then finds the new state.
        const [mark] = await client.notificationMark.updateManyAndReturn({
          data: { state: 'delivered' },
          where: { id: markId, state: 'pending' },
        });
        if (mark === undefined) {
          const existing = await client.notificationMark.findUnique({
            select: { state: true },
            where: { id: markId },
          });
          if (existing === null) return 'not_found';
          return existing.state === 'suppressed'
            ? 'suppressed'
            : 'already_delivered';
        }
        await client.notification.create({
          data: {
            createdAt: deliveredAt,
            id: notificationId,
            markId: mark.id,
            ownerId: mark.ownerId,
            referenceDate: mark.referenceDate,
            sourceId: mark.sourceId,
            sourceType: mark.sourceType,
            trigger: mark.trigger,
            type: mark.type,
          },
        });
        return 'delivered';
      },
      {
        maxWait: NOTIFICATION_DELIVERY_TRANSACTION_LIMITS.maxWaitMs,
        timeout: NOTIFICATION_DELIVERY_TRANSACTION_LIMITS.timeoutMs,
      },
    );
  }

  public clearAtomically(
    command: ClearNotificationMarkCommand,
    endedAt: Date,
  ): Promise<ClearedNotificationMarks> {
    const { sourceId, sourceType } = encodeNotificationSource(command.source);
    const referenceDate =
      command.referenceDate === undefined
        ? null
        : toDate(command.referenceDate);
    return this.client.$transaction(async (client) => {
      await lockNotificationOwner(client, command.ownerId);
      // The purge and the delivery lock the same rows, so the notifications
      // read next cannot appear or disappear before this commits.
      const locked = await client.$queryRaw<{ id: string }[]>`
        SELECT id FROM notification_marks
        WHERE owner_id = ${command.ownerId}::uuid
          AND trigger = ${command.trigger}
          AND source_type = ${sourceType}
          AND source_id = ${sourceId}
          AND condition_ended_at IS NULL
          AND (
            ${referenceDate}::date IS NULL
            OR reference_date = ${referenceDate}::date
          )
        ORDER BY id
        FOR UPDATE
      `;
      const ids = locked.map((mark) => mark.id);
      if (ids.length === 0) return { ended: 0, removed: 0 };
      const removed = await client.notificationMark.deleteMany({
        where: {
          id: { in: ids },
          notification: { is: null },
          state: { not: 'pending' },
        },
      });
      const ended = await client.notificationMark.updateMany({
        data: { conditionEndedAt: endedAt },
        where: { id: { in: ids } },
      });
      return { ended: ended.count, removed: removed.count };
    });
  }

  public async listPendingMarkIds(
    createdUntil: Date,
    limit: number,
  ): Promise<readonly string[]> {
    const rows = await this.client.notificationMark.findMany({
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
      take: limit,
      where: { createdAt: { lte: createdUntil }, state: 'pending' },
    });
    return rows.map((row) => row.id);
  }

  public async listOpenMarks(
    query: Readonly<{
      ownerId: string;
      after: string | null;
      through: string | null;
      limit: number;
    }>,
  ): Promise<readonly OpenNotificationMark[]> {
    const rows = await this.client.notificationMark.findMany({
      orderBy: { id: 'asc' },
      take: query.limit,
      where: {
        conditionEndedAt: null,
        id: {
          ...(query.after === null ? {} : { gt: query.after }),
          ...(query.through === null ? {} : { lte: query.through }),
        },
        ownerId: query.ownerId,
      },
    });
    return rows.map(toOpenMark);
  }

  public async listOpenMarksOf(
    ownerId: string,
    conditions: readonly NotificationCondition[],
  ): Promise<readonly OpenNotificationMark[]> {
    if (conditions.length === 0) return [];
    const rows = await this.client.notificationMark.findMany({
      where: {
        conditionEndedAt: null,
        OR: conditions.map((condition) => ({
          ...sourceKey({ ...condition, ownerId }),
          // An episode is open whatever the day it started.
          ...(isEpisodicTrigger(condition.trigger)
            ? {}
            : { referenceDate: toDate(condition.referenceDate) }),
        })),
        ownerId,
      },
    });
    return rows.map(toOpenMark);
  }

  public async listPendingLaunches(
    ownerId: string,
  ): Promise<readonly NotificationType[]> {
    const rows = await this.client.notificationLaunchOwner.findMany({
      select: { type: true },
      where: { ownerId },
    });
    return notificationTypes.filter((type) =>
      rows.some((row) => row.type === type),
    );
  }

  public async completeLaunch(
    ownerId: string,
    type: NotificationType,
  ): Promise<void> {
    await this.client.notificationLaunchOwner.deleteMany({
      where: { ownerId, type },
    });
  }

  public async recordFailedLaunchRun(
    ownerId: string,
    type: NotificationType,
    limit: number,
  ): Promise<void> {
    const { count } = await this.client.notificationLaunchOwner.deleteMany({
      where: { failedRuns: { gte: limit - 1 }, ownerId, type },
    });
    if (count > 0) return;
    await this.client.notificationLaunchOwner.updateMany({
      data: { failedRuns: { increment: 1 } },
      where: { ownerId, type },
    });
  }

  public purgeAtomically(cutoff: Date, limit: number): Promise<number> {
    return this.client.$transaction(async (client) => {
      const expired = await client.$queryRaw<
        { id: string; mark_id: string; ended: boolean }[]
      >`
        SELECT n.id, n.mark_id, m.condition_ended_at IS NOT NULL AS ended
        FROM notifications n
        JOIN notification_marks m ON m.id = n.mark_id
        WHERE n.created_at <= ${cutoff}::timestamptz
        ORDER BY n.created_at, n.id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      `;
      if (expired.length === 0) return 0;
      await client.notification.deleteMany({
        where: { id: { in: expired.map((row) => row.id) } },
      });
      await client.notificationMark.deleteMany({
        where: {
          id: {
            in: expired.filter((row) => row.ended).map((row) => row.mark_id),
          },
        },
      });
      return expired.length;
    });
  }

  public async listForOwner(
    query: Readonly<{
      ownerId: string;
      unreadOnly: boolean;
      after: NotificationCursor | null;
      limit: number;
    }>,
  ): Promise<readonly Notification[]> {
    const rows = await this.client.notification.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit,
      where: {
        ownerId: query.ownerId,
        ...(query.unreadOnly ? { readAt: null } : {}),
        ...(query.after === null
          ? {}
          : {
              createdAt: { lte: query.after.createdAt },
              OR: [
                { createdAt: { lt: query.after.createdAt } },
                { id: { lt: query.after.id } },
              ],
            }),
      },
    });
    return rows.map(toNotification);
  }

  public countUnreadForOwner(ownerId: string): Promise<number> {
    return this.client.notification.count({ where: { ownerId, readAt: null } });
  }

  public async findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<Notification | null> {
    const row = await this.client.notification.findFirst({
      where: { id, ownerId },
    });
    return row === null ? null : toNotification(row);
  }

  public async markReadForOwner(
    id: string,
    ownerId: string,
    readAt: Date,
  ): Promise<Notification | null> {
    await this.client.notification.updateMany({
      data: { readAt },
      where: { id, ownerId, readAt: null },
    });
    return this.findByIdForOwner(id, ownerId);
  }
}

/**
 * The mark that already stands for this event: the open episode of the
 * source, or the same key. Finding the same key means the condition holds,
 * so a mark whose condition had ended is open again.
 */
async function findRecorded(
  client: Prisma.TransactionClient,
  mark: NotificationMark,
): Promise<Readonly<{ markId: string; state: NotificationMarkState }> | null> {
  if (isEpisodicTrigger(mark.trigger)) {
    const open = await client.notificationMark.findFirst({
      select: { id: true, state: true },
      where: { ...sourceKey(mark), conditionEndedAt: null },
    });
    if (open !== null) return { markId: open.id, state: toState(open.state) };
  }
  // One statement, so the purge either deletes the mark first or waits.
  const [same] = await client.notificationMark.updateManyAndReturn({
    data: { conditionEndedAt: null },
    select: { id: true, state: true },
    where: { ...sourceKey(mark), referenceDate: toDate(mark.referenceDate) },
  });
  return same === undefined
    ? null
    : { markId: same.id, state: toState(same.state) };
}

function sourceKey(
  key: Pick<NotificationMarkKey, 'ownerId' | 'source' | 'trigger'>,
): Readonly<{
  ownerId: string;
  sourceId: string;
  sourceType: string;
  trigger: string;
  type: string;
}> {
  return {
    ...encodeNotificationSource(key.source),
    ownerId: key.ownerId,
    trigger: key.trigger,
    type: notificationTypeOf(key.trigger),
  };
}

function toNotification(row: NotificationRow): Notification {
  const trigger = toTrigger(row.trigger);
  return {
    createdAt: row.createdAt,
    id: row.id,
    ownerId: row.ownerId,
    readAt: row.readAt,
    referenceDate: toCivilDate(row.referenceDate),
    source: decodeNotificationSource(row),
    trigger,
    type: notificationTypeOf(trigger),
  };
}

function toOpenMark(
  row: Readonly<{
    id: string;
    referenceDate: Date;
    sourceId: string;
    sourceType: string;
    trigger: string;
  }>,
): OpenNotificationMark {
  return {
    id: row.id,
    referenceDate: toCivilDate(row.referenceDate),
    source: decodeNotificationSource(row),
    trigger: toTrigger(row.trigger),
  };
}

function toTrigger(value: string): NotificationTrigger {
  const trigger = notificationTriggers.find((code) => code === value);
  if (trigger === undefined) throw new Error('Unknown notification trigger.');
  return trigger;
}

function toState(value: string): NotificationMarkState {
  const state = notificationMarkStates.find((code) => code === value);
  if (state === undefined) throw new Error('Unknown notification mark state.');
  return state;
}

function toDate(date: CivilDate): Date {
  return new Date(`${date.toString()}T00:00:00.000Z`);
}

function toCivilDate(value: Date): CivilDate {
  return CivilDate.parse(value.toISOString().slice(0, 10));
}

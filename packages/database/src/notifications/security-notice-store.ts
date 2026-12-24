import type { SecurityNoticeBuilder } from '@seshat/application';
import { encodeNotificationSource } from '@seshat/domain';

import type { Prisma } from '../generated/prisma/client.js';
import { enqueueBackgroundJob } from '../jobs/enqueue-background-job.js';

/**
 * Stores the notice of an access change and the job that delivers it, in the
 * transaction of that change. The mark is born ended: it stands for one past
 * event, so the hourly check never reads it and the purge deletes it together
 * with its notification (ADR-067).
 */
export async function storeSecurityNotice(
  client: Prisma.TransactionClient,
  userId: string,
  build: SecurityNoticeBuilder,
): Promise<void> {
  const profile = await client.userProfile.findUnique({
    select: { timeZone: true },
    where: { id: userId },
  });
  const { deliveryJob, mark } = build(profile?.timeZone ?? null);
  await client.notificationMark.create({
    data: {
      ...encodeNotificationSource(mark.source),
      conditionEndedAt: mark.createdAt,
      createdAt: mark.createdAt,
      id: mark.id,
      ownerId: mark.ownerId,
      referenceDate: new Date(`${mark.referenceDate.toString()}T00:00:00.000Z`),
      state: mark.state,
      trigger: mark.trigger,
      type: mark.type,
    },
  });
  if (deliveryJob !== null) await enqueueBackgroundJob(client, deliveryJob);
}

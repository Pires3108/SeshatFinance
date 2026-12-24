import type {
  DeliverPendingNotificationUseCase,
  notificationDeliveryJob,
} from '@seshat/application';

import type { JobHandler } from '../jobs/job-handler-registry.js';

/**
 * One short transaction, opened first, so the whole attempt is still ahead of
 * it. A mark already delivered, suppressed or deleted ends the job as done.
 */
export function deliverNotificationHandler(
  delivery: Pick<DeliverPendingNotificationUseCase, 'execute'>,
): JobHandler<typeof notificationDeliveryJob.fields> {
  return async ({ payload, signal }): Promise<void> => {
    signal.throwIfAborted();
    await delivery.execute(payload.markId);
  };
}

import {
  civilDateAt,
  createNotificationMark,
  defaultNotificationPreferences,
  type SecurityNotificationTrigger,
} from '@seshat/domain';

import type { SecurityEvent } from '../auth/security-event.js';
import type { JobFactory } from '../jobs/job-factory.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import type { NotificationMarkWrite } from './deliver-notification.js';
import { notificationDeliveryJob } from './notification-delivery-job.js';

/** Used when the user has no profile row; the profile has the same default. */
const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

/**
 * Builds the notice of an access change, with the time zone of the profile,
 * or null when there is none. The adapter that writes the change calls it and
 * stores its result in the same transaction (ADR-067).
 */
export type SecurityNoticeBuilder = (
  timeZone: string | null,
) => NotificationMarkWrite;

/** Security notices are always on: no preference is read (RN-054). */
export function securityNotice(
  trigger: SecurityNotificationTrigger,
  event: Pick<SecurityEvent, 'id' | 'occurredAt' | 'userId'>,
  jobs: JobFactory,
  identifiers: IdentifierGenerator,
): SecurityNoticeBuilder {
  return (timeZone) => {
    const mark = createNotificationMark(
      {
        createdAt: event.occurredAt,
        id: identifiers.generate(),
        ownerId: event.userId,
        referenceDate: civilDateAt(
          event.occurredAt,
          timeZone ?? DEFAULT_TIME_ZONE,
        ),
        source: { kind: 'security_event', securityEventId: event.id },
        trigger,
      },
      defaultNotificationPreferences,
    );
    return {
      deliveryJob: jobs.create(notificationDeliveryJob, {
        dedupe: ['mark', mark.id],
        ownerId: mark.ownerId,
        payload: { markId: mark.id },
      }),
      mark,
    };
  };
}

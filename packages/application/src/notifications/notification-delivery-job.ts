import { defineJob, jobIdentifier } from '../jobs/job-definition.js';

/**
 * Database time limits of one delivery. They belong to the job definition,
 * which must leave the handler more time than its transaction may take.
 */
export const NOTIFICATION_DELIVERY_TRANSACTION_LIMITS = {
  /** Longest wait for a connection. */
  maxWaitMs: 2_000,
  /** Longest open transaction. */
  timeoutMs: 5_000,
} as const;

/**
 * Delivers one recorded mark. The payload is the mark id only; a payload
 * change needs a `v2` kind (ADR-053). All its attempts end in a few minutes,
 * well before the recovery of pending marks looks at the same mark.
 */
export const notificationDeliveryJob = defineJob({
  fields: { markId: jobIdentifier() },
  kind: 'notification.deliver.v1',
  timeoutMs: 30_000,
  transactionTimeoutMs:
    NOTIFICATION_DELIVERY_TRANSACTION_LIMITS.maxWaitMs +
    NOTIFICATION_DELIVERY_TRANSACTION_LIMITS.timeoutMs,
});

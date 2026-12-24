import {
  createNotificationMark,
  silentNotificationPreferences,
  type NotificationMark,
  type NotificationMarkKey,
  type NotificationMarkState,
  type NotificationPreferences,
} from '@seshat/domain';

import type { JobFactory } from '../jobs/job-factory.js';
import type { NewJob } from '../jobs/job-queue.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import { notificationDeliveryJob } from './notification-delivery-job.js';

/** Days a notification is kept, counted from its creation (ADR-054). */
export const NOTIFICATION_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A new mark and, only when it is pending, the job that delivers it. */
export type NotificationMarkWrite = Readonly<{
  mark: NotificationMark;
  deliveryJob: NewJob | null;
}>;

export type RecordedNotificationMark = Readonly<{
  markId: string;
  state: NotificationMarkState;
  /** False when the event, or the open episode, was already recorded. */
  created: boolean;
}>;

export type NotificationDeliveryResult =
  'delivered' | 'already_delivered' | 'suppressed' | 'not_found';

export type ClearNotificationMarkCommand = Readonly<
  Pick<NotificationMarkKey, 'ownerId' | 'source' | 'trigger'> & {
    /** Only the mark of this date; every date of the source when absent. */
    referenceDate?: NotificationMarkKey['referenceDate'];
  }
>;

export type ClearedNotificationMarks = Readonly<{
  /** Marks deleted now, because no notification uses them. */
  removed: number;
  /** Marks kept until their notification expires. */
  ended: number;
}>;

/** Marks and the notifications created from them, in atomic writes. */
export interface NotificationDeliveryRepository {
  /**
   * Serialized with the owner's preference changes. Reads the preferences,
   * and writes the mark and the job `build` returns, together, unless the
   * key or an open episode of the source is already recorded. A recorded mark
   * keeps its state and is open again if its condition had ended.
   */
  recordAtomically(
    key: NotificationMarkKey,
    build: (preferences: NotificationPreferences) => NotificationMarkWrite,
  ): Promise<RecordedNotificationMark>;
  /** Turns a pending mark into its single notification, in one transaction. */
  deliverAtomically(
    markId: string,
    notificationId: string,
    deliveredAt: Date,
  ): Promise<NotificationDeliveryResult>;
  clearAtomically(
    command: ClearNotificationMarkCommand,
    endedAt: Date,
  ): Promise<ClearedNotificationMarks>;
  /** Oldest first. */
  listPendingMarkIds(
    createdUntil: Date,
    limit: number,
  ): Promise<readonly string[]>;
  /**
   * Deletes up to `limit` notifications created at or before the cutoff, and
   * the marks of those whose condition ended. Returns the notifications
   * deleted.
   */
  purgeAtomically(cutoff: Date, limit: number): Promise<number>;
}

export type RecordNotificationTriggerCommand = NotificationMarkKey &
  Readonly<{
    /** Records without a notice, whatever the preferences (ADR-068). */
    silent?: boolean;
  }>;

/**
 * Records that a condition of ADR-054 started. The caller decides when; this
 * only guarantees one mark per event, and its delivery through the queue.
 */
export class RecordNotificationTriggerUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'recordAtomically'
    >,
    private readonly jobs: JobFactory,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public execute(
    command: RecordNotificationTriggerCommand,
  ): Promise<RecordedNotificationMark> {
    const { silent = false, ...key } = command;
    const id = this.identifiers.generate();
    const createdAt = this.clock.now();
    return this.marks.recordAtomically(key, (preferences) => {
      const mark = createNotificationMark(
        { ...key, createdAt, id },
        silent ? silentNotificationPreferences : preferences,
      );
      return {
        deliveryJob:
          mark.state === 'pending'
            ? this.jobs.create(notificationDeliveryJob, {
                dedupe: ['mark', mark.id],
                ownerId: mark.ownerId,
                payload: { markId: mark.id },
              })
            : null,
        mark,
      };
    });
  }
}

/** Safe to repeat and to run twice at once: one mark, one notification. */
export class DeliverPendingNotificationUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'deliverAtomically'
    >,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public execute(markId: string): Promise<NotificationDeliveryResult> {
    return this.marks.deliverAtomically(
      markId,
      this.identifiers.generate(),
      this.clock.now(),
    );
  }
}

/**
 * The condition ended or its source was eliminated. The mark goes away at
 * once when no notification uses it, otherwise together with the
 * notification. A source in the trash is not an ended condition (ADR-054).
 */
export class ClearNotificationMarkUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'clearAtomically'
    >,
    private readonly clock: Clock,
  ) {}

  public execute(
    command: ClearNotificationMarkCommand,
  ): Promise<ClearedNotificationMarks> {
    return this.marks.clearAtomically(command, this.clock.now());
  }
}

export type NotificationRecoveryResult = Readonly<{
  recovered: number;
  /** Deliveries that failed again; the next run retries them. */
  failed: number;
}>;

/**
 * Delivers marks still pending after `minimumAgeMs`: their job died, was
 * purged or never ran. It delivers directly, because enqueueing the same key
 * again would only return the dead job (ADR-053).
 */
export class RecoverPendingNotificationsUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'listPendingMarkIds'
    >,
    private readonly delivery: Pick<
      DeliverPendingNotificationUseCase,
      'execute'
    >,
    private readonly clock: Clock,
    private readonly minimumAgeMs = 60 * 60 * 1000,
    private readonly batchSize = 100,
  ) {}

  /** `shouldStop` is asked before each delivery. */
  public async execute(
    shouldStop: () => boolean = (): boolean => false,
  ): Promise<NotificationRecoveryResult> {
    const markIds = await this.marks.listPendingMarkIds(
      new Date(this.clock.now().getTime() - this.minimumAgeMs),
      this.batchSize,
    );
    let recovered = 0;
    let failed = 0;
    for (const markId of markIds) {
      if (shouldStop()) break;
      try {
        if ((await this.delivery.execute(markId)) === 'delivered')
          recovered += 1;
      } catch {
        failed += 1;
      }
    }
    return { failed, recovered };
  }
}

export type NotificationPurgeResult = Readonly<{
  deleted: number;
  /** True when the run stopped at its limit; the next run continues. */
  hasMore: boolean;
}>;

/** Retention of ADR-054 (INV-044), in short transactions. */
export class PurgeExpiredNotificationsUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'purgeAtomically'
    >,
    private readonly clock: Clock,
    private readonly batchSize = 200,
    private readonly maximumBatches = 25,
  ) {}

  /** `shouldStop` is asked before each batch. */
  public async execute(
    shouldStop: () => boolean = (): boolean => false,
  ): Promise<NotificationPurgeResult> {
    const cutoff = new Date(
      this.clock.now().getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS,
    );
    let deleted = 0;
    for (let batch = 0; batch < this.maximumBatches; batch += 1) {
      if (shouldStop()) break;
      const count = await this.marks.purgeAtomically(cutoff, this.batchSize);
      deleted += count;
      if (count < this.batchSize) return { deleted, hasMore: false };
    }
    return { deleted, hasMore: true };
  }
}

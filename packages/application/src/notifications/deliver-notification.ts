import {
  createNotificationMark,
  type NotificationMark,
  type NotificationMarkKey,
  type NotificationMarkState,
  type NotificationPreferences,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';

/** Days a notification is kept, counted from its creation (ADR-054). */
export const NOTIFICATION_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Database time limit of one delivery. The job that calls it (US-086 part 2)
 * needs a longer timeout, so an abandoned handler never commits after a retry
 * was already scheduled.
 */
export const NOTIFICATION_DELIVERY_TRANSACTION_LIMITS = {
  /** Longest wait for a connection. */
  maxWaitMs: 2_000,
  /** Longest open transaction. */
  timeoutMs: 5_000,
} as const;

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
   * and writes the mark `build` returns unless the key, or an open episode of
   * the source, is already recorded. A recorded mark keeps its state and is
   * open again if its condition had ended.
   */
  recordAtomically(
    key: NotificationMarkKey,
    build: (preferences: NotificationPreferences) => NotificationMark,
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

export type RecordNotificationTriggerCommand = NotificationMarkKey;

/**
 * Records that a condition of ADR-054 started. The caller decides when; this
 * only guarantees one mark per event. A returned `pending` state means the
 * mark still has to be delivered, also when `created` is false.
 */
export class RecordNotificationTriggerUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'recordAtomically'
    >,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public execute(
    command: RecordNotificationTriggerCommand,
  ): Promise<RecordedNotificationMark> {
    const id = this.identifiers.generate();
    const createdAt = this.clock.now();
    return this.marks.recordAtomically(command, (preferences) =>
      createNotificationMark({ ...command, createdAt, id }, preferences),
    );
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

/** Marks whose delivery was lost: pending for at least `minimumAgeMs`. */
export class ListStalePendingNotificationMarksUseCase {
  public constructor(
    private readonly marks: Pick<
      NotificationDeliveryRepository,
      'listPendingMarkIds'
    >,
    private readonly clock: Clock,
    private readonly minimumAgeMs = 60 * 60 * 1000,
    private readonly batchSize = 100,
  ) {}

  public execute(): Promise<readonly string[]> {
    return this.marks.listPendingMarkIds(
      new Date(this.clock.now().getTime() - this.minimumAgeMs),
      this.batchSize,
    );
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

  public async execute(): Promise<NotificationPurgeResult> {
    const cutoff = new Date(
      this.clock.now().getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS,
    );
    let deleted = 0;
    for (let batch = 0; batch < this.maximumBatches; batch += 1) {
      const count = await this.marks.purgeAtomically(cutoff, this.batchSize);
      deleted += count;
      if (count < this.batchSize) return { deleted, hasMore: false };
    }
    return { deleted, hasMore: true };
  }
}

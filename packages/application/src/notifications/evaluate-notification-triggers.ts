import {
  encodeNotificationSource,
  isEpisodicTrigger,
  type NotificationType,
  notificationTypeOf,
} from '@seshat/domain';

import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import type { UserDirectoryReader } from '../users/update-own-user-profile.js';
import type {
  ClearNotificationMarkUseCase,
  RecordNotificationTriggerUseCase,
} from './deliver-notification.js';
import type {
  NotificationCondition,
  NotificationConditionSource,
} from './notification-condition-sources.js';

/** A mark whose condition has not ended. */
export type OpenNotificationMark = NotificationCondition &
  Readonly<{ id: string }>;

/** What the hourly evaluation needs besides recording and clearing. */
export interface NotificationTriggerRepository {
  /** Open marks by ascending id, in `(after, through]`; null is unbounded. */
  listOpenMarks(
    query: Readonly<{
      ownerId: string;
      after: string | null;
      through: string | null;
      limit: number;
    }>,
  ): Promise<readonly OpenNotificationMark[]>;
  /** The user existed at the launch and has no complete evaluation yet. */
  isLaunchPending(ownerId: string): Promise<boolean>;
  completeLaunch(ownerId: string): Promise<void>;
}

/** Counters only, by type; `owner` is a failure before any type. */
export type NotificationTriggerFailures = Readonly<
  Partial<Record<NotificationType | 'owner', number>>
>;

export type NotificationTriggerResult = Readonly<{
  /** Marks created, with or without a notice. */
  recorded: number;
  /** Marks whose condition ended. */
  ended: number;
  failures: NotificationTriggerFailures;
}>;

/** Most open marks of one user that one run reads and checks. */
export const MAX_CHECKED_MARKS = 2_000;

/**
 * Compares the conditions of ADR-054 with the marks of one user: records
 * what holds and has no mark, and ends the marks whose own record says that
 * the condition is over. Repeating it, or running it twice at once, changes
 * nothing: the marks are unique.
 */
export class EvaluateNotificationTriggersUseCase {
  public constructor(
    private readonly marks: NotificationTriggerRepository,
    private readonly sources: readonly NotificationConditionSource[],
    private readonly recording: Pick<
      RecordNotificationTriggerUseCase,
      'execute'
    >,
    private readonly clearing: Pick<ClearNotificationMarkUseCase, 'execute'>,
    private readonly identifiers: IdentifierGenerator,
    private readonly maximumMarks = MAX_CHECKED_MARKS,
    private readonly pageSize = 200,
  ) {}

  public async execute(ownerId: string): Promise<NotificationTriggerResult> {
    const failures = new Map<NotificationType, number>();
    const fail = (type: NotificationType, count = 1): void => {
      failures.set(type, (failures.get(type) ?? 0) + count);
    };
    // Read first: what holds before the end of the launch gives no notice.
    const silent = await this.marks.isLaunchPending(ownerId);
    const open = await this.openMarks(ownerId);
    const recordedKeys = new Set(open.map(keyOf));

    const holding = new Set<string>();
    let recorded = 0;
    for (const source of this.sources) {
      try {
        const { conditions, failed } = await source.detect(ownerId);
        if (failed > 0) fail(source.type, failed);
        for (const condition of conditions) {
          holding.add(keyOf(condition));
          if (recordedKeys.has(keyOf(condition))) continue;
          try {
            const { created } = await this.recording.execute({
              ...condition,
              ownerId,
              silent,
            });
            if (created) recorded += 1;
          } catch {
            fail(source.type);
          }
        }
      } catch {
        fail(source.type);
      }
    }
    // Any failure keeps the user in the launch: the next run repeats it.
    if (silent && failures.size === 0) await this.marks.completeLaunch(ownerId);

    let ended = 0;
    for (const mark of open) {
      if (holding.has(keyOf(mark))) continue;
      const type = notificationTypeOf(mark.trigger);
      try {
        const source = this.sources.find((item) => item.type === type);
        if ((await source?.check(ownerId, mark)) !== 'ended') continue;
        const cleared = await this.clearing.execute({
          ownerId,
          referenceDate: mark.referenceDate,
          source: mark.source,
          trigger: mark.trigger,
        });
        ended += cleared.ended + cleared.removed;
      } catch {
        // Unknown: the mark stays as it is.
        fail(type);
      }
    }
    return { ended, failures: Object.fromEntries(failures), recorded };
  }

  /**
   * Starts at a random position and wraps around, so a user with more marks
   * than one run reads has all of them checked over several runs.
   */
  private async openMarks(
    ownerId: string,
  ): Promise<readonly OpenNotificationMark[]> {
    const start = this.identifiers.generate();
    const marks: OpenNotificationMark[] = [];
    for (const range of [
      { after: start, through: null },
      { after: null, through: start },
    ]) {
      let { after }: { after: string | null } = range;
      for (;;) {
        const limit = Math.min(this.pageSize, this.maximumMarks - marks.length);
        if (limit <= 0) return marks;
        const page = await this.marks.listOpenMarks({
          after,
          limit,
          ownerId,
          through: range.through,
        });
        marks.push(...page);
        const last = page.at(-1);
        if (last === undefined || page.length < limit) break;
        after = last.id;
      }
    }
    return marks;
  }
}

export type AllNotificationTriggersResult = NotificationTriggerResult &
  Readonly<{ owners: number }>;

/** Every user, in keyset pages; one that fails does not stop the others. */
export class EvaluateAllNotificationTriggersUseCase {
  public constructor(
    private readonly users: UserDirectoryReader,
    private readonly evaluation: Pick<
      EvaluateNotificationTriggersUseCase,
      'execute'
    >,
    private readonly pageSize = 200,
  ) {}

  /** `shouldStop` is asked before each user. */
  public async execute(
    shouldStop: () => boolean = (): boolean => false,
  ): Promise<AllNotificationTriggersResult> {
    const failures: Partial<Record<NotificationType | 'owner', number>> = {};
    let owners = 0;
    let recorded = 0;
    let ended = 0;
    let after: string | null = null;
    for (;;) {
      if (shouldStop()) break;
      const page: readonly string[] = await this.users.listUserIds(
        after,
        this.pageSize,
      );
      for (const ownerId of page) {
        if (shouldStop()) break;
        owners += 1;
        try {
          const result = await this.evaluation.execute(ownerId);
          recorded += result.recorded;
          ended += result.ended;
          for (const [type, count] of Object.entries(result.failures) as [
            NotificationType,
            number,
          ][])
            failures[type] = (failures[type] ?? 0) + count;
        } catch {
          failures.owner = (failures.owner ?? 0) + 1;
        }
      }
      const last = page.at(-1);
      if (last === undefined || page.length < this.pageSize) break;
      after = last;
    }
    return { ended, failures, owners, recorded };
  }
}

/** The key of a mark; an episode is one whatever its date. */
function keyOf(condition: NotificationCondition): string {
  const { sourceId, sourceType } = encodeNotificationSource(condition.source);
  return [
    condition.trigger,
    sourceType,
    sourceId,
    isEpisodicTrigger(condition.trigger)
      ? ''
      : condition.referenceDate.toString(),
  ].join('|');
}

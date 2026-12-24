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
import {
  overdueSeriesOf,
  type DetectedNotificationCondition,
  type NotificationCondition,
  type NotificationConditionSource,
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
  /** Those among `conditions` that have an open mark. */
  listOpenMarksOf(
    ownerId: string,
    conditions: readonly NotificationCondition[],
  ): Promise<readonly OpenNotificationMark[]>;
  /** Types whose launch evaluation is not complete for this user. */
  listPendingLaunches(ownerId: string): Promise<readonly NotificationType[]>;
  completeLaunch(ownerId: string, type: NotificationType): Promise<void>;
  /** Counts one more failed run, and completes the launch at the limit. */
  recordFailedLaunchRun(
    ownerId: string,
    type: NotificationType,
    limit: number,
  ): Promise<void>;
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

/**
 * Failed runs, about a day, after which the launch of a type ends anyway: one
 * record that always fails must not keep the type silent for ever.
 */
export const MAX_FAILED_LAUNCH_RUNS = 24;

export type NotificationEvaluationLimits = Readonly<{
  /** Most open marks of one user that one run reads and checks. */
  checkedMarks: number;
  /** Most marks created for one user in one run; the next run goes on. */
  newMarks: number;
  /** Marks of one query. */
  pageSize: number;
}>;

export const notificationEvaluationLimits: NotificationEvaluationLimits = {
  checkedMarks: 2_000,
  newMarks: 200,
  pageSize: 200,
};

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
    private readonly limits = notificationEvaluationLimits,
  ) {}

  /** `shouldStop` is asked before each type and each mark. */
  public async execute(
    ownerId: string,
    shouldStop: () => boolean = (): boolean => false,
  ): Promise<NotificationTriggerResult> {
    const failures = new Map<NotificationType, number>();
    const fail = (type: NotificationType, count = 1): void => {
      failures.set(type, (failures.get(type) ?? 0) + count);
    };
    // Read first: what holds before the end of the launch gives no notice.
    const launching = await this.marks.listPendingLaunches(ownerId);
    const open = await this.openMarks(ownerId);
    const known = new Set(open.map(keyOf));

    const holding = new Set<string>();
    let recorded = 0;
    for (const source of this.sources) {
      if (shouldStop()) break;
      const launch = launching.includes(source.type);
      /** Recurrences with an earlier date that could not be recorded. */
      const incomplete = new Set<string>();
      let failed = 0;
      let unfinished = false;
      try {
        const detected = await source.detect(ownerId);
        failed += detected.failed;
        for (const condition of detected.conditions)
          holding.add(keyOf(condition));
        for (const condition of silentFirst(
          await this.unrecorded(
            ownerId,
            detected.conditions.filter((item) => !known.has(keyOf(item))),
          ),
        )) {
          if (recorded >= this.limits.newMarks || shouldStop()) {
            unfinished = true;
            break;
          }
          const series = overdueSeriesOf(condition);
          const silent = condition.silent === true;
          // Without the marks of its earlier dates, resolving this one would
          // let them notify late. The next run tries all of them again.
          if (!silent && series !== null && incomplete.has(series)) continue;
          try {
            const { created } = await this.recording.execute({
              ...condition,
              ownerId,
              silent: launch || silent,
            });
            if (created) recorded += 1;
          } catch {
            failed += 1;
            if (silent && series !== null) incomplete.add(series);
          }
        }
      } catch {
        failed += 1;
      }
      if (launch && !unfinished) {
        try {
          await this.settleLaunch(ownerId, source.type, failed);
        } catch {
          failed += 1;
        }
      }
      if (failed > 0) fail(source.type, failed);
    }

    let ended = 0;
    for (const mark of open) {
      if (shouldStop()) break;
      if (holding.has(keyOf(mark))) continue;
      const type = notificationTypeOf(mark.trigger);
      const source = this.sources.find((item) => item.type === type);
      if (source === undefined) continue;
      try {
        if ((await source.check(ownerId, mark)) !== 'ended') continue;
        const cleared = await this.clearing.execute({
          ownerId,
          referenceDate: mark.referenceDate,
          source: mark.source,
          trigger: mark.trigger,
        });
        ended += cleared.ended + cleared.removed;
      } catch {
        // Unknown: the mark stays as it is.
        fail(source.type);
      }
    }
    return { ended, failures: Object.fromEntries(failures), recorded };
  }

  private settleLaunch(
    ownerId: string,
    type: NotificationType,
    failed: number,
  ): Promise<void> {
    return failed === 0
      ? this.marks.completeLaunch(ownerId, type)
      : this.marks.recordFailedLaunchRun(ownerId, type, MAX_FAILED_LAUNCH_RUNS);
  }

  /** Asks for the marks this run did not read, instead of a write for each. */
  private async unrecorded(
    ownerId: string,
    conditions: readonly DetectedNotificationCondition[],
  ): Promise<readonly DetectedNotificationCondition[]> {
    const missing: DetectedNotificationCondition[] = [];
    const { pageSize } = this.limits;
    for (let from = 0; from < conditions.length; from += pageSize) {
      const batch = conditions.slice(from, from + pageSize);
      const marked = new Set(
        (await this.marks.listOpenMarksOf(ownerId, batch)).map(keyOf),
      );
      missing.push(...batch.filter((item) => !marked.has(keyOf(item))));
    }
    return missing;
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
        const limit = Math.min(
          this.limits.pageSize,
          this.limits.checkedMarks - marks.length,
        );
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

  /** `shouldStop` is asked before each user, type and mark. */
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
          const result = await this.evaluation.execute(ownerId, shouldStop);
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

/**
 * A limit or a stop can then only leave out a notice, never the silent marks
 * that keep the earlier dates of the same recurrence from notifying later.
 */
function silentFirst(
  conditions: readonly DetectedNotificationCondition[],
): readonly DetectedNotificationCondition[] {
  return [
    ...conditions.filter((item) => item.silent === true),
    ...conditions.filter((item) => item.silent !== true),
  ];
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

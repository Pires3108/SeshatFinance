import {
  ForecastEventLifecycleError,
  dueInstant,
  FinancialAuditEvent,
  isArchiveDue,
  SYSTEM_AUDIT_ACTOR_ID,
  type ForecastEvent,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  ForecastEventVersionConflictError,
  type ForecastEventRepository,
} from './manage-forecast-event.js';
import { ForecastOccurrenceAlreadyResolvedError } from './realize-forecast-occurrence.js';

/** Keyset position inside one run: after this due date and id. */
export type ArchiveCandidateCursor = Readonly<{ dueOn: string; id: string }>;

/**
 * Cross-owner read for the archive job (US-063): stored-active, optional,
 * dated future events without an active realization whose due date may be
 * 14 elapsed days old at `now`, ordered by due date then id, after `after`,
 * at most `limit`. It may return a few that are not due yet (the job checks
 * each with isArchiveDue).
 */
export interface ExpiredOptionalEventReader {
  listArchiveCandidates(
    now: Date,
    limit: number,
    after: ArchiveCandidateCursor | null,
  ): Promise<readonly ForecastEvent[]>;
}

export type ArchiveExpiredOptionalEventsRepository =
  ExpiredOptionalEventReader & Pick<ForecastEventRepository, 'saveAtomically'>;

export type ArchiveExpiredOptionalEventsResult = Readonly<{
  archived: number;
  /** Changed concurrently (lost race); the next run re-reads them. */
  skipped: number;
  /** Unexpected write failures; reported by the caller without ids. */
  failed: number;
}>;

/** The event changed since it was read; the job leaves it alone. */
class NoLongerArchiveDueError extends Error {
  public constructor() {
    super('The future event is no longer due for the archive.');
    this.name = 'NoLongerArchiveDueError';
  }
}

/**
 * Worker job (US-063, RN-028, RNF-057): persists the `archived` lifecycle
 * of optional dated future events 14 elapsed days or more after due, with
 * one audit entry each by the system actor. Read-time lists already show
 * them as archived from 48 h; this only makes it durable.
 *
 * Never archives an obligation (INV-024) nor an undated event. Idempotent:
 * each write is conditional on the version read and on the stored lifecycle
 * `active`, so concurrent runs produce one transition and one audit, and an
 * event rescheduled or restored meanwhile is re-checked against its new due
 * date. Nothing is paid, transferred or received; no balance changes.
 */
export class ArchiveExpiredOptionalEventsUseCase {
  public constructor(
    private readonly events: ArchiveExpiredOptionalEventsRepository,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly batchSize = 100,
    private readonly maxBatches = 10,
  ) {}

  /**
   * Pages through the candidates by due date then id, so a candidate that
   * keeps failing never blocks the ones after it.
   */
  public async execute(): Promise<ArchiveExpiredOptionalEventsResult> {
    const now = this.clock.now();
    let archived = 0;
    let skipped = 0;
    let failed = 0;
    let after: ArchiveCandidateCursor | null = null;
    for (let batch = 0; batch < this.maxBatches; batch += 1) {
      const candidates = await this.events.listArchiveCandidates(
        now,
        this.batchSize,
        after,
      );
      for (const candidate of candidates) {
        const outcome = await this.archive(candidate, now);
        if (outcome === 'archived') archived += 1;
        else if (outcome === 'skipped') skipped += 1;
        else if (outcome === 'failed') failed += 1;
      }
      const last = candidates.at(-1);
      if (candidates.length < this.batchSize || last === undefined) break;
      after = { dueOn: last.due?.on.toString() ?? '', id: last.id };
    }
    return { archived, failed, skipped };
  }

  private async archive(
    candidate: ForecastEvent,
    now: Date,
  ): Promise<'archived' | 'skipped' | 'failed' | 'not-due'> {
    if (!archiveDue(candidate, now)) return 'not-due';
    try {
      const saved = await this.events.saveAtomically(
        candidate.id,
        candidate.ownerId,
        candidate.version,
        (event) => {
          if (!archiveDue(event, now)) throw new NoLongerArchiveDueError();
          event.archive(now);
          return {
            auditEvents: [
              FinancialAuditEvent.create({
                action: 'archived',
                actorId: SYSTEM_AUDIT_ACTOR_ID,
                id: this.identifiers.generate(),
                occurredAt: now,
                ownerId: event.ownerId,
                resourceId: event.id,
                resourceType: 'forecast-event',
              }),
            ],
            event,
          };
        },
      );
      return saved === null ? 'skipped' : 'archived';
    } catch (error) {
      // Changed concurrently (archived by another run, rescheduled,
      // restored, realized or trashed): the next run re-reads it.
      return isLostRace(error) ? 'skipped' : 'failed';
    }
  }
}

function isLostRace(error: unknown): boolean {
  return (
    error instanceof ForecastEventVersionConflictError ||
    error instanceof ForecastOccurrenceAlreadyResolvedError ||
    error instanceof ForecastEventLifecycleError ||
    error instanceof NoLongerArchiveDueError
  );
}

function archiveDue(event: ForecastEvent, now: Date): boolean {
  return (
    event.lifecycle === 'active' &&
    isArchiveDue({
      dueInstant: dueInstant(event),
      mandatory: event.mandatory,
      now,
    })
  );
}

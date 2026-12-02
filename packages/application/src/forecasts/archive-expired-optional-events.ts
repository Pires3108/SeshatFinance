import {
  dueInstant,
  FinancialAuditEvent,
  isArchiveDue,
  SYSTEM_AUDIT_ACTOR_ID,
  type ForecastEvent,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import type { ForecastEventRepository } from './manage-forecast-event.js';

/**
 * Cross-owner read for the archive job (US-063): stored-active, optional,
 * dated future events without an active realization whose due date may be
 * 14 elapsed days old at `now`, oldest first, at most `limit`. It may return
 * a few that are not due yet (the job checks each with isArchiveDue).
 */
export interface ExpiredOptionalEventReader {
  listArchiveCandidates(
    now: Date,
    limit: number,
  ): Promise<readonly ForecastEvent[]>;
}

export type ArchiveExpiredOptionalEventsRepository =
  ExpiredOptionalEventReader & Pick<ForecastEventRepository, 'saveAtomically'>;

export type ArchiveExpiredOptionalEventsResult = Readonly<{
  archived: number;
  skipped: number;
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
  ) {}

  public async execute(): Promise<ArchiveExpiredOptionalEventsResult> {
    const now = this.clock.now();
    const candidates = await this.events.listArchiveCandidates(
      now,
      this.batchSize,
    );
    let archived = 0;
    let skipped = 0;
    for (const candidate of candidates) {
      if (!archiveDue(candidate, now)) continue;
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
        if (saved === null) skipped += 1;
        else archived += 1;
      } catch {
        // Changed concurrently (archived by another run, rescheduled,
        // restored, realized or trashed); the next run re-reads it.
        skipped += 1;
      }
    }
    return { archived, skipped };
  }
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

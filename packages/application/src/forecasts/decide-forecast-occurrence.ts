import {
  assertRescheduleDate,
  CivilDate,
  decodeOccurrenceId,
  ForecastOccurrenceResolution,
  ForecastWindowTooLargeError,
  originalScheduledOn,
  rescheduledProjected,
  resolveCurrentOccurrence,
  type FinancialAuditEvent,
  type ForecastOccurrenceResolutionSnapshot,
  type ForecastWindow,
  type ProjectedOccurrence,
  type RecurrenceRule,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { ForecastCalendar } from './forecast-calendar.js';
import type { RecurrenceRuleRepository } from './manage-recurrence-rule.js';
import {
  audit,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceNotFoundError,
  rescheduledView,
  serializeForecastRealizationResponse,
  type ForecastOccurrenceLocator,
  type ForecastOccurrenceView,
} from './realize-forecast-occurrence.js';

export const DISCARD_FORECAST_OCCURRENCE_OPERATION =
  'forecast-occurrence.discard';
export const RESCHEDULE_FORECAST_OCCURRENCE_OPERATION =
  'forecast-occurrence.reschedule';

/** The decisions of US-063 that never write a transaction (INV-020). */
export type ForecastOccurrenceDecision = 'discarded' | 'rescheduled';

/** A discard or a reschedule, written in one database transaction. */
export type ForecastDecisionWrite = Readonly<{
  resolution: ForecastOccurrenceResolution;
  /** The active reschedule this decision replaces, already undone. */
  supersedes: ForecastOccurrenceResolution | null;
  auditEvents: readonly FinancialAuditEvent[];
}>;

/** The undo of a discard or a reschedule. */
export type ForecastReopenWrite = Readonly<{
  resolution: ForecastOccurrenceResolution;
  /** The reschedule the undone decision had replaced, reactivated. */
  reactivated: ForecastOccurrenceResolution | null;
  auditEvents: readonly FinancialAuditEvent[];
}>;

/** An active reschedule: the original rule date and its new date. */
export type RescheduledOccurrenceRef = Readonly<{
  ruleId: string;
  scheduledOn: CivilDate;
  rescheduledOn: CivilDate;
}>;

/** Active reschedules whose new date is inside a window. */
export interface RescheduledOccurrenceReader {
  /** At most `limit + 1`, ordered by new date, so callers can refuse more. */
  listActiveReschedules(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly RescheduledOccurrenceRef[]>;
}

/** Owner-scoped persistence of discards and reschedules (US-063). */
export interface ForecastOccurrenceDecisionRepository extends RescheduledOccurrenceReader {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  findActiveForOccurrence(
    occurrenceId: string,
    ownerId: string,
  ): Promise<ForecastOccurrenceResolution | null>;
  /**
   * In one transaction: claims the key, locks the rule FOR UPDATE, checks
   * that the occurrence still resolves to the same terms (version conflict
   * otherwise) and that its only active resolution is `supersedes`
   * (ForecastOccurrenceAlreadyResolvedError otherwise), then undoes
   * `supersedes`, inserts the resolution, the audit and the response.
   */
  decideAtomically(
    request: IdempotencyRequest,
    write: ForecastDecisionWrite,
    response: string,
  ): Promise<string>;
  /**
   * Locks the rule and the active resolution in `state`, checks its
   * version and applies the undo with the audit. `replaced` is the
   * reschedule that decision had replaced; the write reactivates it after
   * the undo. Null when the occurrence has no active resolution in that
   * state.
   */
  reopenAtomically(
    occurrenceId: string,
    ownerId: string,
    state: ForecastOccurrenceDecision,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      replaced: ForecastOccurrenceResolution | null,
    ) => ForecastReopenWrite,
  ): Promise<ForecastOccurrenceResolution | null>;
}

/** Discard and reschedule apply to recurrence occurrences only. */
export class ForecastOccurrenceNotRecurrenceError extends Error {
  public constructor() {
    super(
      'Only recurrence occurrences are discarded or rescheduled here; use the future event routes.',
    );
    this.name = 'ForecastOccurrenceNotRecurrenceError';
  }
}

/** Undo asked for an occurrence without an active discard or reschedule. */
export class ForecastOccurrenceNotDecidedError extends Error {
  public constructor(public readonly state: ForecastOccurrenceDecision) {
    super(`The occurrence is not ${state}.`);
    this.name = 'ForecastOccurrenceNotDecidedError';
  }
}

export type DiscardForecastOccurrenceCommand = Readonly<{
  actorId: string;
  occurrenceId: string;
  idempotencyKey: string;
}>;

export type RescheduleForecastOccurrenceCommand =
  DiscardForecastOccurrenceCommand &
    Readonly<{
      /** Civil date in the occurrence zone, in [today, today + 12 months). */
      on: string;
    }>;

export type ReopenForecastOccurrenceCommand = Readonly<{
  actorId: string;
  occurrenceId: string;
  state: ForecastOccurrenceDecision;
  expectedVersion: number;
}>;

/**
 * Shared flow of a discard or a reschedule of a recurrence occurrence
 * (US-063, RF-063). Idempotent (ADR-035), owner-scoped, audited, and never
 * a transaction nor a balance change (INV-020). It applies to mandatory and
 * optional occurrences, pending, overdue or archived at read time: an
 * obligation stays pending "até ser confirmada, reagendada ou descartada
 * pelo usuário" (ADR-045). An active reschedule is replaced.
 */
abstract class DecideForecastOccurrence {
  protected constructor(
    private readonly locator: Pick<ForecastOccurrenceLocator, 'locate'>,
    private readonly decisions: ForecastOccurrenceDecisionRepository,
    protected readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  protected async decide(
    command: DiscardForecastOccurrenceCommand,
    operation: string,
    payload: Readonly<Record<string, string>>,
    build: (
      occurrence: ProjectedOccurrence,
      id: string,
      at: Date,
    ) => ForecastOccurrenceResolution,
  ): Promise<ForecastOccurrenceView> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const parts = decodeOccurrenceId(command.occurrenceId);
    if (parts.source !== 'recurrence') {
      throw new ForecastOccurrenceNotRecurrenceError();
    }
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation,
      ownerId: command.actorId,
      payload: { ...payload, occurrenceId: command.occurrenceId },
      requestedAt: at,
    };
    const replayed = await this.decisions.findIdempotentResponse(request);
    if (replayed !== null) return parseForecastDecisionResponse(replayed);

    const located = await this.locator.locate(parts, command.actorId);
    if (located === null) throw new ForecastOccurrenceNotFoundError();
    const active = await this.decisions.findActiveForOccurrence(
      located.id,
      command.actorId,
    );
    const supersedes =
      active?.resolutionState === 'rescheduled' ? active : null;
    if (active !== null && supersedes === null) {
      throw new ForecastOccurrenceAlreadyResolvedError();
    }
    const movedTo = supersedes?.rescheduledOn ?? null;
    const occurrence =
      movedTo === null ? located : rescheduledProjected(located, movedTo);
    const resolution = build(occurrence, this.identifiers.generate(), at);
    supersedes?.undo(at);
    const auditEvents = [
      ...(supersedes === null
        ? []
        : [
            audit(this.identifiers, command.actorId, at, supersedes.id, {
              action: 'updated',
              resourceType: 'forecast-occurrence',
            }),
          ]),
      audit(this.identifiers, command.actorId, at, resolution.id, {
        action: 'created',
        resourceType: 'forecast-occurrence',
      }),
    ];
    const stored = await this.decisions.decideAtomically(
      request,
      { auditEvents, resolution, supersedes },
      serializeForecastRealizationResponse(resolution),
    );
    return parseForecastDecisionResponse(stored);
  }
}

/** The holder no longer expects the occurrence; it leaves the projection. */
export class DiscardForecastOccurrenceUseCase extends DecideForecastOccurrence {
  public constructor(
    locator: Pick<ForecastOccurrenceLocator, 'locate'>,
    decisions: ForecastOccurrenceDecisionRepository,
    clock: Clock,
    identifiers: IdentifierGenerator,
  ) {
    super(locator, decisions, clock, identifiers);
  }

  public execute(
    command: DiscardForecastOccurrenceCommand,
  ): Promise<ForecastOccurrenceView> {
    return this.decide(
      command,
      DISCARD_FORECAST_OCCURRENCE_OPERATION,
      {},
      (occurrence, id, at) =>
        ForecastOccurrenceResolution.discard({
          createdAt: at,
          id,
          occurrence,
          ownerId: command.actorId,
        }),
    );
  }
}

/**
 * Moves the occurrence to a civil date in `[today, today + 12 months)` in
 * its zone (else InvalidRescheduleDateError). The id does not change, so it
 * is projected and confirmable on the new date, at most once (INV-021).
 */
export class RescheduleForecastOccurrenceUseCase extends DecideForecastOccurrence {
  public constructor(
    locator: Pick<ForecastOccurrenceLocator, 'locate'>,
    decisions: ForecastOccurrenceDecisionRepository,
    private readonly calendar: Pick<ForecastCalendar, 'todayIn'>,
    clock: Clock,
    identifiers: IdentifierGenerator,
  ) {
    super(locator, decisions, clock, identifiers);
  }

  public execute(
    command: RescheduleForecastOccurrenceCommand,
  ): Promise<ForecastOccurrenceView> {
    const on = CivilDate.parse(command.on);
    return this.decide(
      command,
      RESCHEDULE_FORECAST_OCCURRENCE_OPERATION,
      { on: on.toString() },
      (occurrence, id, at) => {
        assertRescheduleDate(on, this.calendar.todayIn(occurrence.timeZone));
        return ForecastOccurrenceResolution.reschedule({
          createdAt: at,
          id,
          occurrence,
          on,
          ownerId: command.actorId,
        });
      },
    );
  }
}

/**
 * Undoes a discard or a reschedule (If-Match): the occurrence is pending
 * again on its original date, with the id of the version that owns the
 * date today. When the undone decision had replaced a reschedule, that
 * reschedule is reactivated and the occurrence is back on its date.
 */
export class ReopenForecastOccurrenceUseCase {
  public constructor(
    private readonly decisions: Pick<
      ForecastOccurrenceDecisionRepository,
      'reopenAtomically'
    >,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly locator: Pick<ForecastOccurrenceLocator, 'locateCurrent'>,
  ) {}

  public async execute(
    command: ReopenForecastOccurrenceCommand,
  ): Promise<ForecastOccurrenceView> {
    const parts = decodeOccurrenceId(command.occurrenceId);
    if (parts.source !== 'recurrence') {
      throw new ForecastOccurrenceNotRecurrenceError();
    }
    const at = this.clock.now();
    const reactivation: { value: ForecastOccurrenceResolution | null } = {
      value: null,
    };
    const reopened = await this.decisions.reopenAtomically(
      command.occurrenceId,
      command.actorId,
      command.state,
      command.expectedVersion,
      (resolution, replaced) => {
        resolution.undo(at);
        replaced?.reactivate();
        reactivation.value = replaced;
        return {
          auditEvents: [
            resolution,
            ...(replaced === null ? [] : [replaced]),
          ].map((item) =>
            audit(this.identifiers, command.actorId, at, item.id, {
              action: 'updated',
              resourceType: 'forecast-occurrence',
            }),
          ),
          reactivated: reactivation.value,
          resolution,
        };
      },
    );
    if (reopened === null) {
      throw new ForecastOccurrenceNotDecidedError(command.state);
    }
    const current = await this.locator.locateCurrent(parts, command.actorId);
    const back = reactivation.value;
    if (back !== null) {
      return rescheduledView(current ?? back.projectedOccurrence(), back);
    }
    const kept = reopened.projectedOccurrence();
    return {
      occurrence:
        current ?? rescheduledProjected(kept, originalScheduledOn(kept)),
      resolution: null,
      state: 'projected',
    };
  }
}

/**
 * Places active reschedules on their new dates with the terms of the
 * version that owns the original date now. A reschedule whose original
 * date no longer occurs (paused, ended or trashed rule) is not projected.
 */
export function placeReschedules(
  refs: readonly RescheduledOccurrenceRef[],
  ruleOf: (ruleId: string) => RecurrenceRule | null,
): ProjectedOccurrence[] {
  const placed: ProjectedOccurrence[] = [];
  for (const ref of refs) {
    const rule = ruleOf(ref.ruleId);
    if (rule === null) continue;
    const occurrence = resolveCurrentOccurrence(
      rule,
      ref.ruleId,
      ref.scheduledOn,
    );
    if (occurrence !== null) {
      placed.push(rescheduledProjected(occurrence, ref.rescheduledOn));
    }
  }
  return placed;
}

/**
 * Reschedules projected inside a window for the main projection, reading
 * each rule once.
 */
export class RescheduledOccurrenceSource {
  public constructor(
    private readonly reader: RescheduledOccurrenceReader,
    private readonly rules: Pick<RecurrenceRuleRepository, 'findByIdForOwner'>,
  ) {}

  public async occurrencesFor(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly ProjectedOccurrence[]> {
    const refs = await this.reader.listActiveReschedules(
      ownerId,
      window,
      limit,
    );
    if (refs.length > limit) throw new ForecastWindowTooLargeError(limit);
    const rules = new Map<string, RecurrenceRule | null>();
    for (const ref of refs) {
      if (rules.has(ref.ruleId)) continue;
      const rule = await this.rules.findByIdForOwner(ref.ruleId, ownerId);
      rules.set(ref.ruleId, rule?.isOwnedBy(ownerId) === true ? rule : null);
    }
    return placeReschedules(refs, (ruleId) => rules.get(ruleId) ?? null);
  }
}

const dateFields = new Set(['createdAt', 'undoneAt']);

/** The original discard or reschedule, even when it was undone later. */
export function parseForecastDecisionResponse(
  response: string,
): ForecastOccurrenceView {
  const snapshot = JSON.parse(response, (key: string, value: unknown) =>
    dateFields.has(key) && typeof value === 'string' ? new Date(value) : value,
  ) as ForecastOccurrenceResolutionSnapshot;
  const resolution = ForecastOccurrenceResolution.restore(snapshot);
  return {
    occurrence: resolution.projectedOccurrence(),
    resolution,
    state: snapshot.state === 'rescheduled' ? 'rescheduled' : 'discarded',
  };
}

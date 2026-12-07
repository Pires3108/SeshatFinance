import {
  assertRealizationDate,
  CivilDate,
  decodeOccurrenceId,
  FinancialAuditEvent,
  ForecastOccurrenceResolution,
  Money,
  resolveCurrentOccurrence,
  resolveEventOccurrence,
  rescheduledProjected,
  resolveOccurrence,
  startOfCivilDay,
  Transaction,
  type FinancialAuditAction,
  type ForecastOccurrenceResolutionSnapshot,
  type ForecastWindow,
  type OccurrenceIdParts,
  type ProjectedOccurrence,
  type ResolvedOccurrenceIds,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { ForecastCalendar } from './forecast-calendar.js';
import {
  assertForecastReferences,
  type ForecastReferenceSources,
} from './forecast-references.js';
import type { ForecastEventRepository } from './manage-forecast-event.js';
import type { RecurrenceRuleRepository } from './manage-recurrence-rule.js';

export const CONFIRM_FORECAST_OCCURRENCE_OPERATION =
  'forecast-occurrence.confirm';

/** Everything a confirmation writes, in one database transaction. */
export type ForecastRealizationWrite = Readonly<{
  resolution: ForecastOccurrenceResolution;
  /**
   * The active reschedule this confirmation replaces (US-063), already
   * undone by the use case; absent or null when the occurrence is pending
   * on its own date.
   */
  supersedes?: ForecastOccurrenceResolution | null | undefined;
  transaction: Transaction;
  /** IANA zone of the occurrence, stored on the transaction. */
  timeZone: string;
  /**
   * The recurrence version marks the series as a subscription (US-069);
   * stored on the transaction for the journal filter. Absent means false.
   */
  subscription?: boolean | undefined;
  auditEvents: readonly FinancialAuditEvent[];
}>;

/** Everything an undo writes, in one database transaction. */
export type ForecastUndoWrite = Readonly<{
  resolution: ForecastOccurrenceResolution;
  transaction: Transaction;
  /**
   * The reschedule the confirmation had replaced, reactivated (US-063);
   * absent or null when it replaced nothing.
   */
  reactivated?: ForecastOccurrenceResolution | null | undefined;
  auditEvents: readonly FinancialAuditEvent[];
}>;

/** Ids of the active (not undone) resolutions inside a window. */
export interface ResolvedOccurrenceReader {
  listActiveOccurrenceIds(
    ownerId: string,
    window: ForecastWindow,
  ): Promise<ResolvedOccurrenceIds>;
}

/** Event id → declared transaction id of every realized future event. */
export interface EventRealizationReader {
  listActiveEventRealizations(
    ownerId: string,
  ): Promise<ReadonlyMap<string, string>>;
}

/** Owner-scoped persistence of occurrence resolutions (US-062, ADR-045). */
export interface ForecastOccurrenceResolutionRepository
  extends ResolvedOccurrenceReader, EventRealizationReader {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  /** The active resolution of the occurrence, or null. */
  findActiveForOccurrence(
    occurrenceId: string,
    ownerId: string,
  ): Promise<ForecastOccurrenceResolution | null>;
  /**
   * In one transaction: claims the key, locks the rule or the event, checks
   * again that the occurrence exists (ForecastOccurrenceNotFoundError) and
   * has no active resolution (ForecastOccurrenceAlreadyResolvedError), then
   * writes the transaction, the resolution, the audit and the response.
   */
  confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string>;
  /**
   * Locks the source and the active confirmation, checks its version, then
   * applies the undo to the resolution and its transaction with the audit.
   * `replaced` is the reschedule the confirmation replaced (US-063); the
   * write reactivates it after the undo, in the same transaction. Returns
   * null when the occurrence has no active confirmation.
   */
  undoAtomically(
    occurrenceId: string,
    ownerId: string,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      transaction: Transaction,
      replaced?: ForecastOccurrenceResolution | null,
    ) => ForecastUndoWrite,
  ): Promise<ForecastOccurrenceResolution | null>;
}

export class ForecastOccurrenceNotFoundError extends Error {
  public constructor() {
    super('Owned projected occurrence was not found.');
    this.name = 'ForecastOccurrenceNotFoundError';
  }
}

/** The occurrence already has an active resolution (INV-021). */
export class ForecastOccurrenceAlreadyResolvedError extends Error {
  public constructor() {
    super('The occurrence was already resolved.');
    this.name = 'ForecastOccurrenceAlreadyResolvedError';
  }
}

/** Undo asked for an occurrence without an active resolution. */
export class ForecastOccurrenceNotRealizedError extends Error {
  public constructor() {
    super('The occurrence has no declared realization.');
    this.name = 'ForecastOccurrenceNotRealizedError';
  }
}

export class ForecastRealizationVersionConflictError extends Error {
  public constructor() {
    super('The realization was changed by another request.');
    this.name = 'ForecastRealizationVersionConflictError';
  }
}

/** A referenced account or classification is not usable. */
export class InvalidForecastRealizationReferenceError extends Error {
  public constructor(public readonly field: string) {
    super(`The ${field} is not available to the holder.`);
    this.name = 'InvalidForecastRealizationReferenceError';
  }
}

export type ForecastOccurrenceState =
  'projected' | 'confirmed' | 'discarded' | 'rescheduled';

/**
 * One occurrence with its state. Projected: the terms come from the rule or
 * the event and prefill the confirmation form. Confirmed: the terms are the
 * copy kept by the active resolution, which links the declared transaction.
 * Discarded (US-063): the copy kept by the discard; it left the projection.
 * Rescheduled (US-063): still pending, with the current terms on the new
 * date and the same id; it can be confirmed there.
 */
export type ForecastOccurrenceView = Readonly<{
  occurrence: ProjectedOccurrence;
  state: ForecastOccurrenceState;
  resolution: ForecastOccurrenceResolution | null;
}>;

/**
 * Finds the projected occurrence an id names (owner-scoped), or null when
 * it is not a real occurrence: other holder, trashed rule, paused or skipped
 * date, a version that does not own the date, an archived, trashed or
 * undated event.
 */
export class ForecastOccurrenceLocator {
  public constructor(
    private readonly rules: Pick<RecurrenceRuleRepository, 'findByIdForOwner'>,
    private readonly events: Pick<ForecastEventRepository, 'findByIdForOwner'>,
  ) {}

  public async locate(
    parts: OccurrenceIdParts,
    ownerId: string,
  ): Promise<ProjectedOccurrence | null> {
    if (parts.source === 'recurrence') {
      const rule = await this.rules.findByIdForOwner(parts.ruleId, ownerId);
      return rule?.isOwnedBy(ownerId) === true
        ? resolveOccurrence(rule, parts)
        : null;
    }
    const event = await this.events.findByIdForOwner(parts.eventId, ownerId);
    return event?.isOwnedBy(ownerId) === true
      ? resolveEventOccurrence(event, parts)
      : null;
  }

  /**
   * The same occurrence as it is projected now: for a recurrence, the date
   * under the version that owns it today, which may be a later version than
   * the one in the id. Null when the date no longer occurs.
   */
  public async locateCurrent(
    parts: OccurrenceIdParts,
    ownerId: string,
  ): Promise<ProjectedOccurrence | null> {
    if (parts.source === 'event') return this.locate(parts, ownerId);
    const rule = await this.rules.findByIdForOwner(parts.ruleId, ownerId);
    return rule?.isOwnedBy(ownerId) === true
      ? resolveCurrentOccurrence(rule, parts.ruleId, parts.scheduledOn)
      : null;
  }
}

/** The occurrence with its state and confirmation prefill (US-062). */
export class GetForecastOccurrenceUseCase {
  public constructor(
    private readonly locator: ForecastOccurrenceLocator,
    private readonly resolutions: Pick<
      ForecastOccurrenceResolutionRepository,
      'findActiveForOccurrence'
    >,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; occurrenceId: string }>,
  ): Promise<ForecastOccurrenceView> {
    const parts = decodeOccurrenceId(query.occurrenceId);
    const active = await this.resolutions.findActiveForOccurrence(
      query.occurrenceId,
      query.actorId,
    );
    if (active?.resolutionState === 'confirmed') return confirmedView(active);
    if (active?.resolutionState === 'discarded') {
      return {
        occurrence: active.projectedOccurrence(),
        resolution: active,
        state: 'discarded',
      };
    }
    const occurrence = await this.locator.locate(parts, query.actorId);
    if (occurrence === null) throw new ForecastOccurrenceNotFoundError();
    if (active !== null) return rescheduledView(occurrence, active);
    return { occurrence, resolution: null, state: 'projected' };
  }
}

/**
 * The declared realization. The kind and the currency are those of the
 * occurrence; the amount, the date, the account and the classification may
 * be corrected without rewriting the rule or the event. `undefined` keeps
 * the projected value and `null` clears it.
 */
export type ConfirmForecastOccurrenceCommand = Readonly<{
  actorId: string;
  occurrenceId: string;
  idempotencyKey: string;
  /** Required: a realized transaction always belongs to an account. */
  accountId: string;
  /** Positive decimal string in the occurrence currency. */
  amount: string;
  /** Civil date in the occurrence zone; today or earlier. */
  occurredOn: string;
  description?: string | null | undefined;
  categoryId?: string | null | undefined;
  subcategoryId?: string | null | undefined;
  costCenterId?: string | null | undefined;
  counterpartyId?: string | null | undefined;
  counterpartyName?: string | null | undefined;
}>;

/**
 * Records the holder's declaration that a projected occurrence happened
 * outside Seshat Finance (US-062, ADR-045). It writes one ordinary income
 * or expense linked to the occurrence; nothing is paid, transferred or
 * received by the platform. Idempotent (ADR-035) and at most one active
 * transaction per occurrence (INV-021).
 */
export class ConfirmForecastOccurrenceUseCase {
  public constructor(
    private readonly locator: ForecastOccurrenceLocator,
    private readonly resolutions: ForecastOccurrenceResolutionRepository,
    private readonly references: ForecastReferenceSources,
    private readonly calendar: Pick<ForecastCalendar, 'todayIn'>,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ConfirmForecastOccurrenceCommand,
  ): Promise<ForecastOccurrenceView> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const parts = decodeOccurrenceId(command.occurrenceId);
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: CONFIRM_FORECAST_OCCURRENCE_OPERATION,
      ownerId: command.actorId,
      payload: {
        body: JSON.stringify(normalizePayload(command)),
        occurrenceId: command.occurrenceId,
      },
      requestedAt: at,
    };
    const replayed = await this.resolutions.findIdempotentResponse(request);
    if (replayed !== null) return parseForecastRealizationResponse(replayed);

    const located = await this.locator.locate(parts, command.actorId);
    if (located === null) throw new ForecastOccurrenceNotFoundError();
    const active = await this.resolutions.findActiveForOccurrence(
      located.id,
      command.actorId,
    );
    // A rescheduled occurrence is still pending on its new date (US-063):
    // the confirmation replaces the reschedule in the same transaction.
    const supersedes =
      active?.resolutionState === 'rescheduled' ? active : null;
    if (active !== null && supersedes === null) {
      throw new ForecastOccurrenceAlreadyResolvedError();
    }
    const occurrence =
      supersedes === null
        ? located
        : rescheduledView(located, supersedes).occurrence;

    const occurredOn = CivilDate.parse(command.occurredOn);
    assertRealizationDate(
      occurredOn,
      this.calendar.todayIn(occurrence.timeZone),
    );
    const terms = realizedTerms(command, occurrence);
    await assertForecastReferences(
      this.references,
      command.actorId,
      terms,
      null,
      (field) => new InvalidForecastRealizationReferenceError(field),
    );
    const transaction = Transaction.create({
      accountId: terms.accountId,
      amount: terms.amount,
      categoryId: terms.categoryId,
      costCenterId: terms.costCenterId,
      counterpartyId: terms.counterpartyId,
      counterpartyName: terms.counterpartyName,
      createdAt: at,
      description: terms.description,
      id: this.identifiers.generate(),
      kind: occurrence.kind,
      occurredAt: startOfCivilDay(occurredOn, occurrence.timeZone),
      ownerId: command.actorId,
      subcategoryId: terms.subcategoryId,
    });
    const resolution = ForecastOccurrenceResolution.confirm({
      createdAt: at,
      id: this.identifiers.generate(),
      occurrence,
      ownerId: command.actorId,
      transactionId: transaction.id,
    });
    supersedes?.undo(at);
    const stored = await this.resolutions.confirmAtomically(
      request,
      {
        auditEvents: [
          ...(supersedes === null
            ? []
            : [
                audit(this.identifiers, command.actorId, at, supersedes.id, {
                  action: 'updated',
                  resourceType: 'forecast-occurrence',
                }),
              ]),
          audit(this.identifiers, command.actorId, at, transaction.id, {
            action: 'created',
            resourceType: 'transaction',
          }),
          audit(this.identifiers, command.actorId, at, resolution.id, {
            action: 'created',
            resourceType: 'forecast-occurrence',
          }),
        ],
        resolution,
        subscription: occurrence.subscription === true,
        supersedes,
        timeZone: occurrence.timeZone,
        transaction,
      },
      serializeForecastRealizationResponse(resolution),
    );
    return parseForecastRealizationResponse(stored);
  }
}

/**
 * Undoes a declared realization (ADR-045): in one transaction the linked
 * transaction goes to the trash and the occurrence is projected again.
 * Restoring that transaction from the trash is refused afterwards; it may
 * still be eliminated. The answer carries the occurrence as projected now,
 * with the id of the version that owns the date today. When the
 * confirmation had replaced a reschedule (US-063), the reschedule is
 * reactivated and the occurrence is back on its rescheduled date.
 */
export class UndoForecastOccurrenceRealizationUseCase {
  public constructor(
    private readonly resolutions: Pick<
      ForecastOccurrenceResolutionRepository,
      'undoAtomically'
    >,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly locator: Pick<ForecastOccurrenceLocator, 'locateCurrent'>,
  ) {}

  public async execute(
    command: Readonly<{
      actorId: string;
      occurrenceId: string;
      expectedVersion: number;
    }>,
  ): Promise<ForecastOccurrenceView> {
    const parts = decodeOccurrenceId(command.occurrenceId);
    const at = this.clock.now();
    const reactivation: { value: ForecastOccurrenceResolution | null } = {
      value: null,
    };
    const undone = await this.resolutions.undoAtomically(
      command.occurrenceId,
      command.actorId,
      command.expectedVersion,
      (resolution, transaction, replaced) => {
        resolution.undo(at);
        transaction.moveToTrash(at);
        replaced?.reactivate();
        reactivation.value = replaced ?? null;
        return {
          auditEvents: [
            audit(this.identifiers, command.actorId, at, transaction.id, {
              action: 'moved-to-trash',
              resourceType: 'transaction',
            }),
            audit(this.identifiers, command.actorId, at, resolution.id, {
              action: 'updated',
              resourceType: 'forecast-occurrence',
            }),
            ...(replaced == null
              ? []
              : [
                  audit(this.identifiers, command.actorId, at, replaced.id, {
                    action: 'updated',
                    resourceType: 'forecast-occurrence',
                  }),
                ]),
          ],
          reactivated: reactivation.value,
          resolution,
          transaction,
        };
      },
    );
    if (undone === null) throw new ForecastOccurrenceNotRealizedError();
    // The date may no longer occur (paused or ended since the confirmation):
    // the answer then carries the copy kept by the resolution. It is not in
    // the projection; listing the projection is the source of truth.
    const current = await this.locator.locateCurrent(parts, command.actorId);
    const back = reactivation.value;
    if (back !== null) {
      return rescheduledView(current ?? undone.projectedOccurrence(), back);
    }
    return {
      occurrence: current ?? undone.projectedOccurrence(),
      resolution: null,
      state: 'projected',
    };
  }
}

type RealizedTerms = Readonly<{
  amount: Money;
  description: string | null;
  accountId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
}>;

function realizedTerms(
  command: ConfirmForecastOccurrenceCommand,
  occurrence: ProjectedOccurrence,
): RealizedTerms {
  const categoryId =
    command.categoryId === undefined
      ? occurrence.categoryId
      : command.categoryId;
  const subcategoryId =
    command.subcategoryId !== undefined
      ? command.subcategoryId
      : categoryId === occurrence.categoryId
        ? occurrence.subcategoryId
        : null;
  const counterpartyChanged =
    command.counterpartyId !== undefined ||
    command.counterpartyName !== undefined;
  return {
    accountId: command.accountId.toLowerCase(),
    amount: Money.fromDecimal(command.amount, occurrence.amount.currency),
    categoryId,
    costCenterId:
      command.costCenterId === undefined
        ? occurrence.costCenterId
        : command.costCenterId,
    counterpartyId: counterpartyChanged
      ? (command.counterpartyId ?? null)
      : occurrence.counterpartyId,
    counterpartyName: counterpartyChanged
      ? (command.counterpartyName ?? null)
      : occurrence.counterpartyName,
    description:
      command.description === undefined
        ? occurrence.description
        : command.description,
    subcategoryId,
  };
}

/** Fixed key order; absent fields stay absent so `null` differs from absent. */
function normalizePayload(
  command: ConfirmForecastOccurrenceCommand,
): Record<string, string | null> {
  const lower = (
    value: string | null | undefined,
  ): string | null | undefined =>
    typeof value === 'string' ? value.toLowerCase() : value;
  const entries: [string, string | null | undefined][] = [
    ['accountId', lower(command.accountId)],
    ['amount', command.amount],
    ['categoryId', lower(command.categoryId)],
    ['costCenterId', lower(command.costCenterId)],
    ['counterpartyId', lower(command.counterpartyId)],
    ['counterpartyName', command.counterpartyName],
    ['description', command.description],
    ['occurredOn', command.occurredOn],
    ['subcategoryId', lower(command.subcategoryId)],
  ];
  const payload: Record<string, string | null> = {};
  for (const [name, value] of entries) {
    if (value !== undefined) payload[name] = value;
  }
  return payload;
}

export function audit(
  identifiers: IdentifierGenerator,
  actorId: string,
  at: Date,
  resourceId: string,
  kind: Readonly<{
    action: FinancialAuditAction;
    resourceType: 'transaction' | 'forecast-occurrence';
  }>,
): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action: kind.action,
    actorId,
    id: identifiers.generate(),
    occurredAt: at,
    ownerId: actorId,
    resourceId,
    resourceType: kind.resourceType,
  });
}

/**
 * A rescheduled occurrence: the terms as projected now (current rule
 * version) on the new date, with the same id (US-063).
 */
export function rescheduledView(
  occurrence: ProjectedOccurrence,
  resolution: ForecastOccurrenceResolution,
): ForecastOccurrenceView {
  const on = resolution.rescheduledOn;
  return {
    occurrence: on === null ? occurrence : rescheduledProjected(occurrence, on),
    resolution,
    state: 'rescheduled',
  };
}

function confirmedView(
  resolution: ForecastOccurrenceResolution,
): ForecastOccurrenceView {
  return {
    occurrence: resolution.projectedOccurrence(),
    resolution,
    state: 'confirmed',
  };
}

const dateFields = new Set(['createdAt', 'undoneAt']);

export function serializeForecastRealizationResponse(
  resolution: ForecastOccurrenceResolution,
): string {
  return JSON.stringify(resolution.toSnapshot());
}

/** The original confirmation, even when it was undone later (ADR-035). */
export function parseForecastRealizationResponse(
  response: string,
): ForecastOccurrenceView {
  const snapshot = JSON.parse(response, (key: string, value: unknown) =>
    dateFields.has(key) && typeof value === 'string' ? new Date(value) : value,
  ) as ForecastOccurrenceResolutionSnapshot;
  return confirmedView(ForecastOccurrenceResolution.restore(snapshot));
}

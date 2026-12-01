import { CivilDate } from '../calendar/civil-date.js';
import { Money, type MoneySnapshot } from '../money/money.js';
import {
  decodeOccurrenceId,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  type OccurrenceIdParts,
} from './occurrence-id.js';
import type {
  ProjectedOccurrence,
  ProjectionSourceKind,
} from './projection.js';
import type { RecurrenceKind } from './recurrence-rule.js';

/**
 * How an occurrence was resolved (ADR-045). US-062 writes only `confirmed`;
 * `discarded` and `rescheduled` are reserved for US-063.
 */
export const occurrenceResolutionStates = [
  'confirmed',
  'discarded',
  'rescheduled',
] as const;
export type OccurrenceResolutionState =
  (typeof occurrenceResolutionStates)[number];

/**
 * Copy of the projected terms at the moment of the resolution, kept for
 * audit. Amounts are decimal strings with an explicit currency.
 */
export type ProjectedOccurrenceSnapshot = Readonly<{
  kind: RecurrenceKind;
  amount: MoneySnapshot;
  description: string;
  scheduledOn: string;
  dueAt: string | null;
  timeZone: string;
  mandatory: boolean;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
}>;

export type ForecastOccurrenceResolutionSnapshot = Readonly<{
  id: string;
  ownerId: string;
  occurrenceId: string;
  source: ProjectionSourceKind;
  /** Recurrence source only. */
  ruleId: string | null;
  ruleVersion: number | null;
  scheduledOn: string | null;
  /** Event source only. */
  forecastEventId: string | null;
  state: OccurrenceResolutionState;
  rescheduledOn: string | null;
  /** The declared transaction of a confirmation; null otherwise. */
  transactionId: string | null;
  projected: ProjectedOccurrenceSnapshot;
  /** Set when the resolution is undone; the occurrence is projected again. */
  undoneAt: Date | null;
  createdAt: Date;
  /** Optimistic concurrency version; every write increments it. */
  version: number;
}>;

export class InvalidOccurrenceResolutionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidOccurrenceResolutionError';
  }
}

/** The resolution was already undone. */
export class OccurrenceResolutionUndoneError extends Error {
  public constructor() {
    super('The occurrence resolution was already undone.');
    this.name = 'OccurrenceResolutionUndoneError';
  }
}

/**
 * The date a confirmation declares is after today in the occurrence zone. A
 * confirmation records something that already happened outside Seshat
 * Finance, so a future date is refused.
 */
export class FutureRealizationDateError extends Error {
  public constructor() {
    super('A realization cannot be declared on a future date.');
    this.name = 'FutureRealizationDateError';
  }
}

/** Refuses a declared date after `today` (both in the occurrence zone). */
export function assertRealizationDate(
  occurredOn: CivilDate,
  today: CivilDate,
): void {
  if (occurredOn.compare(today) > 0) throw new FutureRealizationDateError();
}

/**
 * The resolution of one projected occurrence (US-062, ADR-045). A
 * confirmation only records the holder's declaration that the fact happened
 * outside the application; it links the declared transaction. At most one
 * resolution per occurrence is active (not undone), and the rule or event
 * that produced the occurrence is never rewritten.
 */
export class ForecastOccurrenceResolution {
  private constructor(private state: ForecastOccurrenceResolutionSnapshot) {}

  public static confirm(
    properties: Readonly<{
      id: string;
      ownerId: string;
      occurrence: ProjectedOccurrence;
      transactionId: string;
      createdAt: Date;
    }>,
  ): ForecastOccurrenceResolution {
    const parts = decodeOccurrenceId(properties.occurrence.id);
    return ForecastOccurrenceResolution.restore({
      ...sourceColumns(parts),
      createdAt: properties.createdAt,
      id: properties.id,
      occurrenceId: properties.occurrence.id,
      ownerId: properties.ownerId,
      projected: snapshotOfProjected(properties.occurrence),
      rescheduledOn: null,
      state: 'confirmed',
      transactionId: properties.transactionId,
      undoneAt: null,
      version: 1,
    });
  }

  public static restore(
    snapshot: ForecastOccurrenceResolutionSnapshot,
  ): ForecastOccurrenceResolution {
    if (!occurrenceResolutionStates.includes(snapshot.state)) {
      throw new InvalidOccurrenceResolutionError('Unknown resolution state.');
    }
    if (
      (snapshot.state === 'confirmed') !==
      (snapshot.transactionId !== null)
    ) {
      throw new InvalidOccurrenceResolutionError(
        'Only a confirmation links a transaction, and it always does.',
      );
    }
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
      throw new InvalidOccurrenceResolutionError('Invalid version.');
    }
    const parts = decodeOccurrenceId(snapshot.occurrenceId);
    const columns = sourceColumns(parts);
    if (
      columns.source !== snapshot.source ||
      columns.ruleId !== snapshot.ruleId ||
      columns.ruleVersion !== snapshot.ruleVersion ||
      columns.scheduledOn !== snapshot.scheduledOn ||
      columns.forecastEventId !== snapshot.forecastEventId
    ) {
      throw new InvalidOccurrenceResolutionError(
        'The source columns do not match the occurrence id.',
      );
    }
    Money.restore(snapshot.projected.amount);
    return new ForecastOccurrenceResolution({ ...snapshot });
  }

  public get id(): string {
    return this.state.id;
  }

  public get ownerId(): string {
    return this.state.ownerId;
  }

  public get occurrenceId(): string {
    return this.state.occurrenceId;
  }

  public get transactionId(): string | null {
    return this.state.transactionId;
  }

  public get version(): number {
    return this.state.version;
  }

  /** Not undone: the occurrence is resolved and leaves the projection. */
  public get isActive(): boolean {
    return this.state.undoneAt === null;
  }

  public isOwnedBy(ownerId: string): boolean {
    return this.state.ownerId === ownerId;
  }

  /** Undoes the resolution; the occurrence becomes projected again. */
  public undo(at: Date): void {
    if (this.state.undoneAt !== null) {
      throw new OccurrenceResolutionUndoneError();
    }
    this.state = {
      ...this.state,
      undoneAt: at,
      version: this.state.version + 1,
    };
  }

  /** The projected occurrence as it was when it was resolved. */
  public projectedOccurrence(): ProjectedOccurrence {
    return restoreProjected(this.state.occurrenceId, this.state.projected);
  }

  public toSnapshot(): ForecastOccurrenceResolutionSnapshot {
    return { ...this.state, projected: { ...this.state.projected } };
  }
}

type SourceColumns = Pick<
  ForecastOccurrenceResolutionSnapshot,
  'source' | 'ruleId' | 'ruleVersion' | 'scheduledOn' | 'forecastEventId'
>;

function sourceColumns(parts: OccurrenceIdParts): SourceColumns {
  return parts.source === 'recurrence'
    ? {
        forecastEventId: null,
        ruleId: parts.ruleId,
        ruleVersion: parts.ruleVersion,
        scheduledOn: parts.scheduledOn.toString(),
        source: 'recurrence',
      }
    : {
        forecastEventId: parts.eventId,
        ruleId: null,
        ruleVersion: null,
        scheduledOn: null,
        source: 'event',
      };
}

export function snapshotOfProjected(
  occurrence: ProjectedOccurrence,
): ProjectedOccurrenceSnapshot {
  return {
    accountId: occurrence.accountId,
    amount: occurrence.amount.toSnapshot(),
    categoryId: occurrence.categoryId,
    costCenterId: occurrence.costCenterId,
    counterpartyId: occurrence.counterpartyId,
    counterpartyName: occurrence.counterpartyName,
    description: occurrence.description,
    dueAt: occurrence.dueAt?.toISOString() ?? null,
    kind: occurrence.kind,
    mandatory: occurrence.mandatory,
    scheduledOn: occurrence.scheduledOn.toString(),
    subcategoryId: occurrence.subcategoryId,
    timeZone: occurrence.timeZone,
  };
}

function restoreProjected(
  occurrenceId: string,
  value: ProjectedOccurrenceSnapshot,
): ProjectedOccurrence {
  const parts = decodeOccurrenceId(occurrenceId);
  const scheduledOn = CivilDate.parse(value.scheduledOn);
  return {
    accountId: value.accountId,
    amount: Money.restore(value.amount),
    categoryId: value.categoryId,
    costCenterId: value.costCenterId,
    counterpartyId: value.counterpartyId,
    counterpartyName: value.counterpartyName,
    description: value.description,
    dueAt: value.dueAt === null ? null : new Date(value.dueAt),
    eventId: parts.source === 'event' ? parts.eventId : null,
    id:
      parts.source === 'event'
        ? encodeEventOccurrenceId(parts.eventId)
        : encodeRecurrenceOccurrenceId(
            parts.ruleId,
            parts.ruleVersion,
            parts.scheduledOn,
          ),
    kind: value.kind,
    mandatory: value.mandatory,
    ruleId: parts.source === 'recurrence' ? parts.ruleId : null,
    ruleVersion: parts.source === 'recurrence' ? parts.ruleVersion : null,
    scheduledOn,
    source: parts.source,
    subcategoryId: value.subcategoryId,
    timeZone: value.timeZone,
  };
}

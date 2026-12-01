import {
  CivilDate,
  Currency,
  dueInstant,
  encodeEventOccurrenceId,
  FinancialAuditEvent,
  ForecastEvent,
  forecastEventStatus,
  InvalidForecastEventError,
  Money,
  type FinancialAuditAction,
  type ForecastDueStatus,
  type ForecastEventDue,
  type ForecastEventKind,
  type ForecastEventLifecycle,
  type ForecastEventSnapshot,
  type ForecastEventTerms,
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
import type {
  EventRealizationReader,
  ForecastOccurrenceResolutionRepository,
} from './realize-forecast-occurrence.js';

export const CREATE_FORECAST_EVENT_OPERATION = 'forecast-event.create';

/** The event and its audit entries, written in one transaction in order. */
export type ForecastEventWrite = Readonly<{
  event: ForecastEvent;
  auditEvents: readonly FinancialAuditEvent[];
}>;

/** Owner-scoped persistence of future events (US-061). */
export interface ForecastEventRepository {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  findByIdForOwner(id: string, ownerId: string): Promise<ForecastEvent | null>;
  /** Events of one lifecycle, dated first by due date, then undated. */
  listForOwner(
    ownerId: string,
    lifecycle: ForecastEventLifecycle,
  ): Promise<readonly ForecastEvent[]>;
  /** Claims the key and inserts the event, the audit and the response. */
  insertAtomically(
    request: IdempotencyRequest,
    write: ForecastEventWrite,
    serialize: (event: ForecastEvent) => string,
  ): Promise<string>;
  /**
   * Locks the owned event, checks the expected version and saves the event
   * and the audit atomically. Returns null when the event is not owned. A
   * broken reference throws InvalidForecastEventReferenceError.
   */
  saveAtomically(
    id: string,
    ownerId: string,
    expectedVersion: number,
    build: (event: ForecastEvent) => ForecastEventWrite,
  ): Promise<ForecastEvent | null>;
}

export class ForecastEventNotFoundError extends Error {
  public constructor() {
    super('Owned future event was not found.');
    this.name = 'ForecastEventNotFoundError';
  }
}

export class ForecastEventVersionConflictError extends Error {
  public constructor() {
    super('The future event was changed by another request.');
    this.name = 'ForecastEventVersionConflictError';
  }
}

/** A referenced account or classification is not usable by the holder. */
export class InvalidForecastEventReferenceError extends Error {
  public constructor(field: string) {
    super(`The ${field} is not available to the holder.`);
    this.name = 'InvalidForecastEventReferenceError';
  }
}

export type ForecastEventTermsInput = Readonly<{
  kind: ForecastEventKind;
  amount: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  accountId?: string | null | undefined;
  categoryId?: string | null | undefined;
  subcategoryId?: string | null | undefined;
  costCenterId?: string | null | undefined;
  counterpartyId?: string | null | undefined;
  counterpartyName?: string | null | undefined;
  mandatory: boolean;
}>;

/**
 * Due date input: `dueOn` null (or absent) means undated; `dueAt` is an
 * ISO-8601 instant with offset that must fall on `dueOn` in the event zone.
 */
export type ForecastEventDueInput = Readonly<{
  dueOn?: string | null | undefined;
  dueAt?: string | null | undefined;
}>;

export type CreateForecastEventCommand = ForecastEventTermsInput &
  ForecastEventDueInput &
  Readonly<{ actorId: string; idempotencyKey: string }>;

/** Changed fields only; undefined keeps the current value, null clears it. */
export type ForecastEventTermsChanges = {
  readonly [K in keyof ForecastEventTermsInput]?:
    ForecastEventTermsInput[K] | undefined;
};

export type UpdateForecastEventCommand = ForecastEventTermsChanges &
  Readonly<{ actorId: string; eventId: string; expectedVersion: number }>;

export type RescheduleForecastEventCommand = ForecastEventDueInput &
  Readonly<{ actorId: string; eventId: string; expectedVersion: number }>;

export const forecastEventLifecycleActions = [
  'archive',
  'restore',
  'trash',
  'restore-from-trash',
] as const;
export type ForecastEventLifecycleAction =
  (typeof forecastEventLifecycleActions)[number];

export type ChangeForecastEventLifecycleCommand = Readonly<{
  actorId: string;
  eventId: string;
  action: ForecastEventLifecycleAction;
  expectedVersion: number;
}>;

/** An event with its read-time status and due instant (injected clock). */
export type ForecastEventView = Readonly<{
  event: ForecastEvent;
  status: ForecastDueStatus;
  dueInstant: Date | null;
  /**
   * Declared transaction when the holder recorded that the event happened
   * (US-062, "realizado declarado"); null while it is still projected.
   */
  realizedTransactionId: string | null;
}>;

export function forecastEventView(
  event: ForecastEvent,
  now: Date,
  realizedTransactionId: string | null = null,
): ForecastEventView {
  return {
    dueInstant: dueInstant(event),
    event,
    realizedTransactionId,
    status: forecastEventStatus(event, now),
  };
}

/** The stored lifecycles plus `realized`: events with a declared realization. */
export const forecastEventListFilters = [
  'active',
  'archived',
  'trashed',
  'realized',
] as const;
export type ForecastEventListFilter = (typeof forecastEventListFilters)[number];

/**
 * Registers a future event (US-061). It stores only the hypothesis: no
 * transaction is created and no balance changes (INV-020).
 */
export class CreateForecastEventUseCase {
  public constructor(
    private readonly events: ForecastEventRepository,
    private readonly references: ForecastReferenceSources,
    private readonly calendar: ForecastCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: CreateForecastEventCommand,
  ): Promise<ForecastEventView> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: CREATE_FORECAST_EVENT_OPERATION,
      ownerId: command.actorId,
      payload: {
        due: JSON.stringify(normalizeDue(command)),
        terms: JSON.stringify(normalizeInput(command)),
      },
      requestedAt: at,
    };
    const replayed = await this.events.findIdempotentResponse(request);
    if (replayed !== null) {
      return forecastEventView(parseForecastEventResponse(replayed), at);
    }
    const terms = toForecastEventTerms(command);
    await assertReferences(this.references, command.actorId, terms, null);
    const timeZone = await this.calendar.timeZoneOf(command.actorId);
    const event = ForecastEvent.create({
      createdAt: at,
      due: toDue(command),
      id: this.identifiers.generate(),
      ownerId: command.actorId,
      terms,
      timeZone,
      today: this.calendar.todayIn(timeZone),
    });
    const stored = await this.events.insertAtomically(
      request,
      {
        auditEvents: [
          audit(
            command.actorId,
            at,
            this.identifiers.generate(),
            event.id,
            'created',
          ),
        ],
        event,
      },
      serializeForecastEventResponse,
    );
    return forecastEventView(parseForecastEventResponse(stored), at);
  }
}

/** Lists one lifecycle (active by default), undated events included. */
export class ListForecastEventsUseCase {
  public constructor(
    private readonly events: Pick<ForecastEventRepository, 'listForOwner'>,
    private readonly clock: Clock,
    private readonly realizations?: EventRealizationReader,
  ) {}

  /**
   * Read-time lists (ADR-045), the stored lifecycle unchanged:
   * - `active`: stored active, not expired and not realized;
   * - `archived`: stored archived, plus stored active optional events 48 h
   *   or more past due (expired before the 14-day worker persists them),
   *   realized ones excluded;
   * - `trashed`: stored trashed;
   * - `realized`: events whose realization the holder declared (US-062).
   */
  public async execute(
    actorId: string,
    lifecycle: ForecastEventListFilter = 'active',
  ): Promise<readonly ForecastEventView[]> {
    const now = this.clock.now();
    const realized =
      (await this.realizations?.listActiveEventRealizations(actorId)) ??
      new Map<string, string>();
    const views = async (
      stored: ForecastEventLifecycle,
    ): Promise<ForecastEventView[]> =>
      (await this.events.listForOwner(actorId, stored)).map((event) =>
        forecastEventView(event, now, realized.get(event.id) ?? null),
      );
    const pending = (view: ForecastEventView): boolean =>
      view.realizedTransactionId === null;
    switch (lifecycle) {
      case 'active':
        return (await views('active')).filter(
          (view) => pending(view) && view.status !== 'expired',
        );
      case 'archived': {
        const [archived, active] = await Promise.all([
          views('archived'),
          views('active'),
        ]);
        return [
          ...archived,
          ...active.filter((view) => view.status === 'expired'),
        ]
          .filter(pending)
          .sort(byDue);
      }
      case 'trashed':
        return views('trashed');
      case 'realized': {
        if (realized.size === 0) return [];
        const [active, archived] = await Promise.all([
          views('active'),
          views('archived'),
        ]);
        return [...active, ...archived]
          .filter((view) => !pending(view))
          .sort(byDue);
      }
    }
  }
}

export class GetForecastEventUseCase {
  public constructor(
    private readonly events: Pick<ForecastEventRepository, 'findByIdForOwner'>,
    private readonly clock: Clock,
    private readonly resolutions?: Pick<
      ForecastOccurrenceResolutionRepository,
      'findActiveForOccurrence'
    >,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; eventId: string }>,
  ): Promise<ForecastEventView> {
    const event = await this.events.findByIdForOwner(
      query.eventId,
      query.actorId,
    );
    if (event === null) throw new ForecastEventNotFoundError();
    const resolution = await this.resolutions?.findActiveForOccurrence(
      encodeEventOccurrenceId(event.id),
      query.actorId,
    );
    return forecastEventView(
      event,
      this.clock.now(),
      resolution?.transactionId ?? null,
    );
  }
}

/** Edits the terms of an active event (If-Match); the due date stays. */
export class UpdateForecastEventUseCase {
  public constructor(
    private readonly events: ForecastEventRepository,
    private readonly references: ForecastReferenceSources,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: UpdateForecastEventCommand,
  ): Promise<ForecastEventView> {
    const current = await this.events.findByIdForOwner(
      command.eventId,
      command.actorId,
    );
    if (current === null) throw new ForecastEventNotFoundError();
    if (current.version !== command.expectedVersion) {
      throw new ForecastEventVersionConflictError();
    }
    const terms = mergeTerms(current.terms(), command);
    await assertReferences(
      this.references,
      command.actorId,
      terms,
      current.terms(),
    );
    const at = this.clock.now();
    const auditId = this.identifiers.generate();
    const saved = await this.events.saveAtomically(
      command.eventId,
      command.actorId,
      command.expectedVersion,
      (event) => {
        event.update(terms, at);
        return {
          auditEvents: [
            audit(command.actorId, at, auditId, event.id, 'updated'),
          ],
          event,
        };
      },
    );
    if (saved === null) throw new ForecastEventNotFoundError();
    return forecastEventView(saved, at);
  }
}

/**
 * Moves the due date to today or later within the horizon (event zone), or
 * removes it. The occurrence id does not change and no balance changes.
 */
export class RescheduleForecastEventUseCase {
  public constructor(
    private readonly events: ForecastEventRepository,
    private readonly calendar: Pick<ForecastCalendar, 'todayIn'>,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: RescheduleForecastEventCommand,
  ): Promise<ForecastEventView> {
    const due = toDue(command);
    const at = this.clock.now();
    const auditId = this.identifiers.generate();
    const unarchiveAuditId = this.identifiers.generate();
    const saved = await this.events.saveAtomically(
      command.eventId,
      command.actorId,
      command.expectedVersion,
      (event) => {
        const wasArchived = event.lifecycle === 'archived';
        event.reschedule(due, this.calendar.todayIn(event.timeZone), at);
        const updated = audit(
          command.actorId,
          at,
          auditId,
          event.id,
          'updated',
        );
        return {
          // Rescheduling an archived event also brings it back (ADR-045).
          auditEvents: wasArchived
            ? [
                updated,
                audit(
                  command.actorId,
                  at,
                  unarchiveAuditId,
                  event.id,
                  'unarchived',
                ),
              ]
            : [updated],
          event,
        };
      },
    );
    if (saved === null) throw new ForecastEventNotFoundError();
    return forecastEventView(saved, at);
  }
}

/** Archive, restore, trash or restore from the trash, audited (If-Match). */
export class ChangeForecastEventLifecycleUseCase {
  public constructor(
    private readonly events: ForecastEventRepository,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ChangeForecastEventLifecycleCommand,
  ): Promise<ForecastEventView> {
    const at = this.clock.now();
    const auditId = this.identifiers.generate();
    const saved = await this.events.saveAtomically(
      command.eventId,
      command.actorId,
      command.expectedVersion,
      (event) => {
        const action = applyLifecycle(event, command.action, at);
        return {
          auditEvents: [audit(command.actorId, at, auditId, event.id, action)],
          event,
        };
      },
    );
    if (saved === null) throw new ForecastEventNotFoundError();
    return forecastEventView(saved, at);
  }
}

/** Dated events by due date, undated last, then by id (stable). */
function byDue(left: ForecastEventView, right: ForecastEventView): number {
  const a = left.event.due?.on ?? null;
  const b = right.event.due?.on ?? null;
  if (a !== null && b !== null && a.compare(b) !== 0) return a.compare(b);
  if (a === null && b !== null) return 1;
  if (a !== null && b === null) return -1;
  if (left.event.id === right.event.id) return 0;
  return left.event.id < right.event.id ? -1 : 1;
}

function applyLifecycle(
  event: ForecastEvent,
  action: ForecastEventLifecycleAction,
  at: Date,
): FinancialAuditAction {
  switch (action) {
    case 'archive':
      event.archive(at);
      return 'archived';
    case 'restore':
      event.restore(at);
      return 'unarchived';
    case 'trash':
      event.trash(at);
      return 'moved-to-trash';
    case 'restore-from-trash':
      event.restoreFromTrash(at);
      return 'restored-from-trash';
  }
}

function assertReferences(
  sources: ForecastReferenceSources,
  ownerId: string,
  terms: ForecastEventTerms,
  current: ForecastEventTerms | null,
): Promise<void> {
  return assertForecastReferences(
    sources,
    ownerId,
    terms,
    current,
    (field) => new InvalidForecastEventReferenceError(field),
  );
}

/** Builds domain terms from the request fields; the domain validates them. */
export function toForecastEventTerms(
  input: ForecastEventTermsInput,
): ForecastEventTerms {
  const currency = Currency.create(
    input.currencyCode,
    input.currencyMinorUnitScale,
  );
  return {
    accountId: input.accountId ?? null,
    amount: Money.fromDecimal(input.amount, currency),
    categoryId: input.categoryId ?? null,
    costCenterId: input.costCenterId ?? null,
    counterpartyId: input.counterpartyId ?? null,
    counterpartyName: input.counterpartyName ?? null,
    description: input.description,
    kind: input.kind,
    mandatory: input.mandatory,
    subcategoryId: input.subcategoryId ?? null,
  };
}

function toDue(input: ForecastEventDueInput): ForecastEventDue {
  const dueOn = input.dueOn ?? null;
  const dueAt = input.dueAt ?? null;
  if (dueOn === null) {
    if (dueAt !== null) {
      throw new InvalidForecastEventError('A due instant needs its date.');
    }
    return null;
  }
  return {
    at: dueAt === null ? null : parseInstant(dueAt),
    on: CivilDate.parse(dueOn),
  };
}

function parseInstant(value: string): Date {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) {
    throw new InvalidForecastEventError('The due instant is not valid.');
  }
  return instant;
}

/** A new currency needs a new amount; the domain validates the rest. */
function mergeTerms(
  current: ForecastEventTerms,
  changes: ForecastEventTermsChanges,
): ForecastEventTerms {
  const currency = Currency.create(
    changes.currencyCode ?? current.amount.currency.code,
    changes.currencyMinorUnitScale ?? current.amount.currency.minorUnitScale,
  );
  if (
    !currency.equals(current.amount.currency) &&
    changes.amount === undefined
  ) {
    throw new InvalidForecastEventError(
      'A new currency needs the amount in that currency.',
    );
  }
  return {
    accountId: pick(changes.accountId, current.accountId),
    amount: Money.fromDecimal(
      changes.amount ?? current.amount.toDecimal(),
      currency,
    ),
    categoryId: pick(changes.categoryId, current.categoryId),
    costCenterId: pick(changes.costCenterId, current.costCenterId),
    counterpartyId: pick(changes.counterpartyId, current.counterpartyId),
    counterpartyName: pick(changes.counterpartyName, current.counterpartyName),
    description: changes.description ?? current.description,
    kind: changes.kind ?? current.kind,
    mandatory: changes.mandatory ?? current.mandatory,
    subcategoryId: pick(changes.subcategoryId, current.subcategoryId),
  };
}

function pick<T>(change: T | null | undefined, current: T | null): T | null {
  return change === undefined ? current : change;
}

function normalizeInput(
  input: ForecastEventTermsInput,
): Record<string, unknown> {
  return {
    accountId: input.accountId?.toLowerCase() ?? null,
    amount: input.amount,
    categoryId: input.categoryId?.toLowerCase() ?? null,
    costCenterId: input.costCenterId?.toLowerCase() ?? null,
    counterpartyId: input.counterpartyId?.toLowerCase() ?? null,
    counterpartyName: input.counterpartyName?.trim() ?? null,
    currency: `${input.currencyCode}:${String(input.currencyMinorUnitScale)}`,
    description: input.description.trim(),
    kind: input.kind,
    mandatory: input.mandatory,
    subcategoryId: input.subcategoryId?.toLowerCase() ?? null,
  };
}

function normalizeDue(input: ForecastEventDueInput): Record<string, unknown> {
  const dueAt = input.dueAt ?? null;
  const instant = dueAt === null ? null : new Date(dueAt);
  return {
    dueAt:
      instant === null || Number.isNaN(instant.getTime())
        ? dueAt
        : instant.toISOString(),
    dueOn: input.dueOn ?? null,
  };
}

function audit(
  actorId: string,
  at: Date,
  id: string,
  eventId: string,
  action: FinancialAuditAction,
): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action,
    actorId,
    id,
    occurredAt: at,
    ownerId: actorId,
    resourceId: eventId,
    resourceType: 'forecast-event',
  });
}

type SerializedEvent = Omit<
  ForecastEventSnapshot,
  'archivedAt' | 'createdAt' | 'dueAt' | 'trashedAt' | 'updatedAt'
> & {
  archivedAt: string | null;
  createdAt: string;
  dueAt: string | null;
  trashedAt: string | null;
  updatedAt: string;
};

export function serializeForecastEventResponse(event: ForecastEvent): string {
  const snapshot = event.toSnapshot();
  const serialized: SerializedEvent = {
    ...snapshot,
    archivedAt: snapshot.archivedAt?.toISOString() ?? null,
    createdAt: snapshot.createdAt.toISOString(),
    dueAt: snapshot.dueAt?.toISOString() ?? null,
    trashedAt: snapshot.trashedAt?.toISOString() ?? null,
    updatedAt: snapshot.updatedAt.toISOString(),
  };
  return JSON.stringify(serialized);
}

export function parseForecastEventResponse(response: string): ForecastEvent {
  const raw = JSON.parse(response) as SerializedEvent;
  const instant = (value: string | null): Date | null =>
    value === null ? null : new Date(value);
  return ForecastEvent.restore({
    ...raw,
    archivedAt: instant(raw.archivedAt),
    createdAt: new Date(raw.createdAt),
    dueAt: instant(raw.dueAt),
    trashedAt: instant(raw.trashedAt),
    updatedAt: new Date(raw.updatedAt),
  });
}

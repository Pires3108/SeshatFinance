import { CivilDate } from '../calendar/civil-date.js';
import { civilDateAt, startOfCivilDay } from '../calendar/zoned-time.js';
import { Money, type MoneySnapshot } from '../money/money.js';
import { forecastHorizon } from './forecast-horizon.js';
import { classifyDue, type ForecastDueStatus } from './overdue.js';
import { isValidTimeZone } from './recurrence-rule.js';

export const forecastEventLifecycles = [
  'active',
  'archived',
  'trashed',
] as const;
export type ForecastEventLifecycle = (typeof forecastEventLifecycles)[number];

export const forecastEventKinds = ['income', 'expense'] as const;
export type ForecastEventKind = (typeof forecastEventKinds)[number];

const MAX_DESCRIPTION_LENGTH = 255;
const MAX_COUNTERPARTY_LENGTH = 120;

/**
 * When the event is expected: a civil date, optionally with the exact
 * instant (whose civil date in the event zone is that date), or null for
 * an undated event.
 */
export type ForecastEventDue = Readonly<{
  on: CivilDate;
  at: Date | null;
}> | null;

/** The same essential fields as a transaction, plus the obligation. */
export type ForecastEventTerms = Readonly<{
  kind: ForecastEventKind;
  amount: Money;
  description: string;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  /** An owned counterparty, exclusive with the free-text name. */
  counterpartyId: string | null;
  counterpartyName: string | null;
  mandatory: boolean;
}>;

export type ForecastEventSnapshot = Readonly<{
  id: string;
  ownerId: string;
  kind: ForecastEventKind;
  amount: MoneySnapshot;
  description: string;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  mandatory: boolean;
  dueOn: string | null;
  dueAt: Date | null;
  /** IANA zone of the profile when the event was registered; immutable. */
  timeZone: string;
  lifecycle: ForecastEventLifecycle;
  archivedAt: Date | null;
  trashedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Optimistic concurrency version; every write increments it. */
  version: number;
}>;

export class InvalidForecastEventError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidForecastEventError';
  }
}

export class ForecastEventLifecycleError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ForecastEventLifecycleError';
  }
}

/**
 * An optional event 48 h or more past due cannot go back to the active
 * list by restoring: it would be expired again at once. Rescheduling it
 * reactivates it with a new due date.
 */
export class ForecastEventExpiredError extends ForecastEventLifecycleError {
  public constructor() {
    super('Reagende o evento para restaurá-lo.');
    this.name = 'ForecastEventExpiredError';
  }
}

/**
 * An explicit future event declared by the holder (US-061, RF-059,
 * ADR-045). It is a hypothesis: registering, editing or rescheduling it
 * never creates a transaction nor changes a balance (INV-020), and Seshat
 * Finance never pays, transfers or receives anything it describes.
 */
export class ForecastEvent {
  private constructor(private state: ForecastEventSnapshot) {}

  /**
   * `today` is the civil date in the event zone: a due date must be from
   * today on and inside the 12-month horizon, as in a reschedule.
   */
  public static create(
    input: Readonly<{
      id: string;
      ownerId: string;
      timeZone: string;
      terms: ForecastEventTerms;
      due: ForecastEventDue;
      today: CivilDate;
      createdAt: Date;
    }>,
  ): ForecastEvent {
    const timeZone = validTimeZone(input.timeZone);
    const createdAt = validInstant(input.createdAt);
    const due = validDue(input.due, timeZone);
    assertSchedulable(due, input.today);
    return new ForecastEvent({
      ...termsSnapshot(input.terms),
      archivedAt: null,
      createdAt,
      dueAt: due?.at ?? null,
      dueOn: due === null ? null : due.on.toString(),
      id: required(input.id, 'id'),
      lifecycle: 'active',
      ownerId: required(input.ownerId, 'ownerId'),
      timeZone,
      trashedAt: null,
      updatedAt: createdAt,
      version: 1,
    });
  }

  public static restore(snapshot: ForecastEventSnapshot): ForecastEvent {
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
      throw new InvalidForecastEventError(
        'The event version must be a positive integer.',
      );
    }
    if (!forecastEventLifecycles.includes(snapshot.lifecycle)) {
      throw new InvalidForecastEventError('Unknown event lifecycle.');
    }
    const archivedAt = optionalInstant(snapshot.archivedAt);
    const trashedAt = optionalInstant(snapshot.trashedAt);
    if (
      (snapshot.lifecycle === 'active' &&
        (archivedAt !== null || trashedAt !== null)) ||
      (snapshot.lifecycle === 'archived' &&
        (archivedAt === null || trashedAt !== null)) ||
      (snapshot.lifecycle === 'trashed' && trashedAt === null)
    ) {
      throw new InvalidForecastEventError(
        'The lifecycle instants do not match the lifecycle.',
      );
    }
    const timeZone = validTimeZone(snapshot.timeZone);
    if (snapshot.dueOn === null && snapshot.dueAt !== null) {
      throw new InvalidForecastEventError('A due instant needs its date.');
    }
    const due = validDue(
      snapshot.dueOn === null
        ? null
        : { at: snapshot.dueAt, on: CivilDate.parse(snapshot.dueOn) },
      timeZone,
    );
    return new ForecastEvent({
      ...termsSnapshot(termsOf(snapshot)),
      archivedAt,
      createdAt: validInstant(snapshot.createdAt),
      dueAt: due?.at ?? null,
      dueOn: due === null ? null : due.on.toString(),
      id: required(snapshot.id, 'id'),
      lifecycle: snapshot.lifecycle,
      ownerId: required(snapshot.ownerId, 'ownerId'),
      timeZone,
      trashedAt,
      updatedAt: validInstant(snapshot.updatedAt),
      version: snapshot.version,
    });
  }

  public get id(): string {
    return this.state.id;
  }

  public get ownerId(): string {
    return this.state.ownerId;
  }

  public get timeZone(): string {
    return this.state.timeZone;
  }

  public get lifecycle(): ForecastEventLifecycle {
    return this.state.lifecycle;
  }

  public get version(): number {
    return this.state.version;
  }

  public get mandatory(): boolean {
    return this.state.mandatory;
  }

  public get due(): ForecastEventDue {
    return this.state.dueOn === null
      ? null
      : {
          at: this.state.dueAt === null ? null : new Date(this.state.dueAt),
          on: CivilDate.parse(this.state.dueOn),
        };
  }

  public isOwnedBy(ownerId: string): boolean {
    return this.state.ownerId === ownerId;
  }

  public terms(): ForecastEventTerms {
    return termsOf(this.state);
  }

  /** Changes the terms of an active event; the due date stays. */
  public update(terms: ForecastEventTerms, at: Date): void {
    this.assertLifecycle(['active'], 'Only an active event can be edited.');
    this.change({ ...this.state, ...termsSnapshot(terms) }, at);
  }

  /**
   * Moves the due date to today or later within the horizon, or removes it.
   * An archived event comes back to the active list; the identity of its
   * occurrence does not change.
   */
  public reschedule(due: ForecastEventDue, today: CivilDate, at: Date): void {
    this.assertLifecycle(
      ['active', 'archived'],
      'A trashed event cannot be rescheduled.',
    );
    const next = validDue(due, this.state.timeZone);
    assertSchedulable(next, today);
    this.change(
      {
        ...this.state,
        archivedAt: null,
        dueAt: next?.at ?? null,
        dueOn: next === null ? null : next.on.toString(),
        lifecycle: 'active',
      },
      at,
    );
  }

  public archive(at: Date): void {
    this.assertLifecycle(['active'], 'Only an active event can be archived.');
    const archivedAt = validInstant(at);
    this.change({ ...this.state, archivedAt, lifecycle: 'archived' }, at);
  }

  /**
   * Archived back to active, only while it is undated or not expired at
   * `at` (an expired optional event must be rescheduled instead).
   */
  public restore(at: Date): void {
    this.assertLifecycle(
      ['archived'],
      'Only an archived event can be restored.',
    );
    if (forecastEventStatus(this, at) === 'expired') {
      throw new ForecastEventExpiredError();
    }
    this.change({ ...this.state, archivedAt: null, lifecycle: 'active' }, at);
  }

  public trash(at: Date): void {
    this.assertLifecycle(
      ['active', 'archived'],
      'The event is already in the trash.',
    );
    const trashedAt = validInstant(at);
    this.change({ ...this.state, lifecycle: 'trashed', trashedAt }, at);
  }

  /** Back from the trash to archived when it had been archived, else active. */
  public restoreFromTrash(at: Date): void {
    this.assertLifecycle(
      ['trashed'],
      'Only a trashed event can be restored from the trash.',
    );
    this.change(
      {
        ...this.state,
        lifecycle: this.state.archivedAt === null ? 'active' : 'archived',
        trashedAt: null,
      },
      at,
    );
  }

  public toSnapshot(): ForecastEventSnapshot {
    return {
      ...this.state,
      amount: {
        ...this.state.amount,
        currency: { ...this.state.amount.currency },
      },
      archivedAt: copy(this.state.archivedAt),
      createdAt: new Date(this.state.createdAt.getTime()),
      dueAt: copy(this.state.dueAt),
      trashedAt: copy(this.state.trashedAt),
      updatedAt: new Date(this.state.updatedAt.getTime()),
    };
  }

  private assertLifecycle(
    allowed: readonly ForecastEventLifecycle[],
    message: string,
  ): void {
    if (!allowed.includes(this.state.lifecycle)) {
      throw new ForecastEventLifecycleError(message);
    }
  }

  private change(next: ForecastEventSnapshot, at: Date): void {
    const updatedAt = validInstant(at);
    if (updatedAt.getTime() < this.state.updatedAt.getTime()) {
      throw new InvalidForecastEventError(
        'An event change cannot precede the last one.',
      );
    }
    this.state = { ...next, updatedAt, version: this.state.version + 1 };
  }
}

/**
 * The instant an event falls due (ADR-045): the due instant when it has
 * one, else the start of the civil day after the due date in the event
 * zone (DST-safe). Null for an undated event.
 */
export function dueInstant(event: ForecastEvent): Date | null {
  return dueInstantOf(event.due, event.timeZone);
}

export function dueInstantOf(
  due: ForecastEventDue,
  timeZone: string,
): Date | null {
  if (due === null) return null;
  return due.at ?? startOfCivilDay(due.on.addDays(1), timeZone);
}

/** Read-time status of an event with an injected `now` (see classifyDue). */
export function forecastEventStatus(
  event: ForecastEvent,
  now: Date,
): ForecastDueStatus {
  return classifyDue({
    dueInstant: dueInstant(event),
    mandatory: event.mandatory,
    now,
  });
}

function assertSchedulable(due: ForecastEventDue, today: CivilDate): void {
  if (due === null) return;
  const horizon = forecastHorizon(today);
  if (due.on.compare(horizon.from) < 0) {
    throw new InvalidForecastEventError(
      'The due date cannot be before today in the event time zone.',
    );
  }
  if (due.on.compare(horizon.toExclusive) >= 0) {
    throw new InvalidForecastEventError(
      'The due date must be inside the 12-month horizon.',
    );
  }
}

function validDue(due: ForecastEventDue, timeZone: string): ForecastEventDue {
  if (due === null) return null;
  if (!(due.on instanceof CivilDate)) {
    throw new InvalidForecastEventError('The due date is not valid.');
  }
  if (due.at === null) return { at: null, on: due.on };
  const at = validInstant(due.at);
  if (!civilDateAt(at, timeZone).equals(due.on)) {
    throw new InvalidForecastEventError(
      'The due instant must fall on the due date in the event time zone.',
    );
  }
  return { at, on: due.on };
}

function termsOf(state: ForecastEventSnapshot): ForecastEventTerms {
  return {
    accountId: state.accountId,
    amount: Money.restore(state.amount),
    categoryId: state.categoryId,
    costCenterId: state.costCenterId,
    counterpartyId: state.counterpartyId,
    counterpartyName: state.counterpartyName,
    description: state.description,
    kind: state.kind,
    mandatory: state.mandatory,
    subcategoryId: state.subcategoryId,
  };
}

type TermsSnapshot = Pick<
  ForecastEventSnapshot,
  | 'kind'
  | 'amount'
  | 'description'
  | 'accountId'
  | 'categoryId'
  | 'subcategoryId'
  | 'costCenterId'
  | 'counterpartyId'
  | 'counterpartyName'
  | 'mandatory'
>;

function termsSnapshot(terms: ForecastEventTerms): TermsSnapshot {
  if (!forecastEventKinds.includes(terms.kind)) {
    throw new InvalidForecastEventError('Unknown event kind.');
  }
  if (
    !(terms.amount instanceof Money) ||
    terms.amount.compare(Money.fromMinorUnits(0n, terms.amount.currency)) <= 0
  ) {
    throw new InvalidForecastEventError('The amount must be positive.');
  }
  if (typeof terms.mandatory !== 'boolean') {
    throw new InvalidForecastEventError('Mandatory must be true or false.');
  }
  const counterpartyId = optionalId(terms.counterpartyId);
  const counterpartyName = optionalText(
    terms.counterpartyName,
    MAX_COUNTERPARTY_LENGTH,
    'counterparty name',
  );
  if (counterpartyId !== null && counterpartyName !== null) {
    throw new InvalidForecastEventError(
      'A counterparty is either a registered one or free text, not both.',
    );
  }
  const categoryId = optionalId(terms.categoryId);
  const subcategoryId = optionalId(terms.subcategoryId);
  if (subcategoryId !== null && categoryId === null) {
    throw new InvalidForecastEventError('A subcategory needs its category.');
  }
  return {
    accountId: optionalId(terms.accountId),
    amount: terms.amount.toSnapshot(),
    categoryId,
    costCenterId: optionalId(terms.costCenterId),
    counterpartyId,
    counterpartyName,
    description: requiredText(terms.description),
    kind: terms.kind,
    mandatory: terms.mandatory,
    subcategoryId,
  };
}

function validTimeZone(value: string): string {
  if (!isValidTimeZone(value)) {
    throw new InvalidForecastEventError('An IANA time zone is required.');
  }
  return value.trim();
}

function optionalId(value: string | null): string | null {
  if (value === null) return null;
  const id = typeof value === 'string' ? value.trim() : '';
  if (id.length === 0) {
    throw new InvalidForecastEventError('A referenced id cannot be blank.');
  }
  return id;
}

function optionalText(
  value: string | null,
  max: number,
  label: string,
): string | null {
  if (value === null) return null;
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) return null;
  if (text.length > max) {
    throw new InvalidForecastEventError(
      `The ${label} must have at most ${String(max)} characters.`,
    );
  }
  return text;
}

function requiredText(value: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) {
    throw new InvalidForecastEventError('The description is required.');
  }
  if (text.length > MAX_DESCRIPTION_LENGTH) {
    throw new InvalidForecastEventError(
      `The description must have at most ${String(MAX_DESCRIPTION_LENGTH)} characters.`,
    );
  }
  return text;
}

function required(value: string, field: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) {
    throw new InvalidForecastEventError(`The event ${field} is required.`);
  }
  return text;
}

function validInstant(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidForecastEventError('Event instants must be valid dates.');
  }
  return new Date(value.getTime());
}

function optionalInstant(value: Date | null): Date | null {
  return value === null ? null : validInstant(value);
}

function copy(value: Date | null): Date | null {
  return value === null ? null : new Date(value.getTime());
}

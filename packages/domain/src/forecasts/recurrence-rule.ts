import { CivilDate } from '../calendar/civil-date.js';
import { Money, type MoneySnapshot } from '../money/money.js';

export const recurrenceRuleLifecycles = ['active', 'ended', 'trashed'] as const;
export type RecurrenceRuleLifecycle = (typeof recurrenceRuleLifecycles)[number];

export const recurrenceKinds = ['income', 'expense'] as const;
export type RecurrenceKind = (typeof recurrenceKinds)[number];

export const recurrenceFrequencies = [
  'daily',
  'weekly',
  'biweekly',
  'monthly',
  'yearly',
  'custom',
] as const;
export type RecurrenceFrequency = (typeof recurrenceFrequencies)[number];

export const recurrenceCustomUnits = ['day', 'week', 'month', 'year'] as const;
export type RecurrenceCustomUnit = (typeof recurrenceCustomUnits)[number];

/** What a monthly or yearly series does on a day that the month lacks. */
export const recurrenceMissingDayPolicies = ['last-valid-day', 'skip'] as const;
export type RecurrenceMissingDayPolicy =
  (typeof recurrenceMissingDayPolicies)[number];

export const recurrenceVersionStatuses = ['active', 'paused'] as const;
export type RecurrenceVersionStatus =
  (typeof recurrenceVersionStatuses)[number];

export const DEFAULT_RECURRENCE_TIME_ZONE = 'America/Sao_Paulo';
export const MAX_RECURRENCE_INTERVAL = 999;
export const MAX_RECURRENCE_OCCURRENCES = 9999;
export const MAX_RECURRENCE_VERSIONS = 500;
const MAX_DESCRIPTION_LENGTH = 255;
const MAX_COUNTERPARTY_LENGTH = 120;

/**
 * The terms of a recurrence: the same essential fields as a transaction plus
 * the schedule (ADR-045). The start date and time zone belong to the rule and
 * never change, so every version shares one anchor.
 */
export type RecurrenceTerms = Readonly<{
  kind: RecurrenceKind;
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
  /**
   * Marks the series as a subscription (US-069, RF-071). Organizational
   * only; absent means false. Copied to each declared realization.
   */
  subscription?: boolean | undefined;
  frequency: RecurrenceFrequency;
  /** N of "every N units"; always 1 unless the frequency is custom. */
  intervalCount: number;
  customUnit: RecurrenceCustomUnit | null;
  /** Inclusive end date; at most one of endOn and occurrenceCount. */
  endOn: CivilDate | null;
  /** Inclusive count over the whole series (paused and skipped included). */
  occurrenceCount: number | null;
  missingDayPolicy: RecurrenceMissingDayPolicy;
}>;

export type RecurrenceRuleVersionSnapshot = Readonly<{
  number: number;
  effectiveFrom: string;
  status: RecurrenceVersionStatus;
  kind: RecurrenceKind;
  amount: MoneySnapshot;
  description: string;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  mandatory: boolean;
  subscription: boolean;
  frequency: RecurrenceFrequency;
  intervalCount: number;
  customUnit: RecurrenceCustomUnit | null;
  endOn: string | null;
  occurrenceCount: number | null;
  missingDayPolicy: RecurrenceMissingDayPolicy;
  createdAt: Date;
}>;

export type RecurrenceRuleSnapshot = Readonly<{
  id: string;
  ownerId: string;
  startOn: string;
  timeZone: string;
  lifecycle: RecurrenceRuleLifecycle;
  /** Last civil date that still produces occurrences once ended. */
  endedOn: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Optimistic concurrency version; every write increments it. */
  version: number;
  versions: readonly RecurrenceRuleVersionSnapshot[];
}>;

export class InvalidRecurrenceRuleError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidRecurrenceRuleError';
  }
}

export class RecurrenceRuleLifecycleError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'RecurrenceRuleLifecycleError';
  }
}

/**
 * A holder's recurrence rule (US-059, RF-036, ADR-045). It only describes
 * expected events: it never creates a transaction nor changes a balance
 * (INV-020), and Seshat Finance never executes anything it describes.
 *
 * Editing, pausing or resuming "from date D" appends version v+1 that applies
 * from D on; earlier dates keep their version. A civil date belongs to the
 * version with the greatest effective date not after it (ties go to the
 * newest version).
 */
export class RecurrenceRule {
  private constructor(private state: RecurrenceRuleSnapshot) {}

  public static create(
    input: Readonly<{
      id: string;
      ownerId: string;
      startOn: CivilDate;
      timeZone: string;
      terms: RecurrenceTerms;
      createdAt: Date;
    }>,
  ): RecurrenceRule {
    const createdAt = validInstant(input.createdAt);
    const startOn = input.startOn.toString();
    return new RecurrenceRule({
      createdAt,
      endedOn: null,
      id: required(input.id, 'id'),
      lifecycle: 'active',
      ownerId: required(input.ownerId, 'ownerId'),
      startOn,
      timeZone: validTimeZone(input.timeZone),
      updatedAt: createdAt,
      version: 1,
      versions: [
        versionSnapshot(
          input.terms,
          input.startOn,
          1,
          input.startOn,
          'active',
          createdAt,
        ),
      ],
    });
  }

  public static restore(snapshot: RecurrenceRuleSnapshot): RecurrenceRule {
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
      throw new InvalidRecurrenceRuleError(
        'The rule version must be a positive integer.',
      );
    }
    if (!recurrenceRuleLifecycles.includes(snapshot.lifecycle)) {
      throw new InvalidRecurrenceRuleError('Unknown recurrence lifecycle.');
    }
    if (
      (snapshot.lifecycle === 'active' && snapshot.endedOn !== null) ||
      (snapshot.lifecycle === 'ended' && snapshot.endedOn === null)
    ) {
      throw new InvalidRecurrenceRuleError(
        'An ended rule, and only an ended one, has an end date.',
      );
    }
    if (snapshot.versions.length === 0) {
      throw new InvalidRecurrenceRuleError(
        'A rule needs at least one version.',
      );
    }
    const startOn = CivilDate.parse(snapshot.startOn);
    const ordered = [...snapshot.versions].sort((a, b) => a.number - b.number);
    let previous: CivilDate | null = null;
    const versions = ordered.map((item, index) => {
      if (item.number !== index + 1) {
        throw new InvalidRecurrenceRuleError(
          'Rule versions must be numbered 1, 2, 3 and so on.',
        );
      }
      const effectiveFrom = CivilDate.parse(item.effectiveFrom);
      assertEffectiveFrom(effectiveFrom, startOn, previous);
      previous = effectiveFrom;
      if (!recurrenceVersionStatuses.includes(item.status)) {
        throw new InvalidRecurrenceRuleError('Unknown version status.');
      }
      return versionSnapshot(
        termsFromSnapshot(item),
        startOn,
        item.number,
        effectiveFrom,
        item.status,
        validInstant(item.createdAt),
      );
    });
    return new RecurrenceRule({
      createdAt: validInstant(snapshot.createdAt),
      endedOn:
        snapshot.endedOn === null
          ? null
          : CivilDate.parse(snapshot.endedOn).toString(),
      id: required(snapshot.id, 'id'),
      lifecycle: snapshot.lifecycle,
      ownerId: required(snapshot.ownerId, 'ownerId'),
      startOn: startOn.toString(),
      timeZone: validTimeZone(snapshot.timeZone),
      updatedAt: validInstant(snapshot.updatedAt),
      version: snapshot.version,
      versions,
    });
  }

  public get id(): string {
    return this.state.id;
  }

  public get ownerId(): string {
    return this.state.ownerId;
  }

  public get startOn(): CivilDate {
    return CivilDate.parse(this.state.startOn);
  }

  public get timeZone(): string {
    return this.state.timeZone;
  }

  public get lifecycle(): RecurrenceRuleLifecycle {
    return this.state.lifecycle;
  }

  public get endedOn(): CivilDate | null {
    return this.state.endedOn === null
      ? null
      : CivilDate.parse(this.state.endedOn);
  }

  public get version(): number {
    return this.state.version;
  }

  /** Number of the newest rule version. */
  public get currentVersion(): number {
    return this.state.versions.length;
  }

  public get versions(): readonly RecurrenceRuleVersionSnapshot[] {
    return this.state.versions.map(copyVersion);
  }

  public get latest(): RecurrenceRuleVersionSnapshot {
    return copyVersion(this.newest());
  }

  public isOwnedBy(ownerId: string): boolean {
    return this.state.ownerId === ownerId;
  }

  /** Terms of the newest version, ready to be changed and revised. */
  public latestTerms(): RecurrenceTerms {
    return termsFromSnapshot(this.newest());
  }

  /** The version that owns a civil date, or null before the start date. */
  public versionOn(date: CivilDate): RecurrenceRuleVersionSnapshot | null {
    let owner: RecurrenceRuleVersionSnapshot | null = null;
    for (const item of this.state.versions) {
      if (CivilDate.parse(item.effectiveFrom).compare(date) <= 0) owner = item;
    }
    return owner === null ? null : copyVersion(owner);
  }

  /** Changes the terms from `from` on, keeping the current pause status. */
  public revise(from: CivilDate, terms: RecurrenceTerms, at: Date): void {
    assertSameShape(this.newest(), terms);
    this.append(from, terms, this.newest().status, at);
  }

  /** From `from` on, the dates of the series are not projected. */
  public pause(from: CivilDate, at: Date): void {
    if (this.newest().status === 'paused') {
      throw new RecurrenceRuleLifecycleError('The rule is already paused.');
    }
    this.append(from, this.latestTerms(), 'paused', at);
  }

  public resume(from: CivilDate, at: Date): void {
    if (this.newest().status !== 'paused') {
      throw new RecurrenceRuleLifecycleError('Only a paused rule can resume.');
    }
    this.append(from, this.latestTerms(), 'active', at);
  }

  /** Stops generating occurrences after `on`; confirmations remain. */
  public end(on: CivilDate, at: Date): void {
    if (this.state.lifecycle !== 'active') {
      throw new RecurrenceRuleLifecycleError('Only an active rule can end.');
    }
    this.change(
      { ...this.state, endedOn: on.toString(), lifecycle: 'ended' },
      at,
    );
  }

  public trash(at: Date): void {
    if (this.state.lifecycle === 'trashed') {
      throw new RecurrenceRuleLifecycleError('The rule is already trashed.');
    }
    this.change({ ...this.state, lifecycle: 'trashed' }, at);
  }

  /** Back from the trash to active, or to ended when it had been ended. */
  public restoreFromTrash(at: Date): void {
    if (this.state.lifecycle !== 'trashed') {
      throw new RecurrenceRuleLifecycleError(
        'Only a trashed rule can be restored.',
      );
    }
    this.change(
      {
        ...this.state,
        lifecycle: this.state.endedOn === null ? 'active' : 'ended',
      },
      at,
    );
  }

  public toSnapshot(): RecurrenceRuleSnapshot {
    return {
      ...this.state,
      createdAt: new Date(this.state.createdAt.getTime()),
      updatedAt: new Date(this.state.updatedAt.getTime()),
      versions: this.state.versions.map(copyVersion),
    };
  }

  private append(
    from: CivilDate,
    terms: RecurrenceTerms,
    status: RecurrenceVersionStatus,
    at: Date,
  ): void {
    if (this.state.lifecycle !== 'active') {
      throw new RecurrenceRuleLifecycleError(
        'Only an active rule can be changed.',
      );
    }
    if (this.state.versions.length >= MAX_RECURRENCE_VERSIONS) {
      throw new InvalidRecurrenceRuleError('The rule has too many versions.');
    }
    const startOn = this.startOn;
    assertEffectiveFrom(
      from,
      startOn,
      CivilDate.parse(this.newest().effectiveFrom),
    );
    const createdAt = validInstant(at);
    const next = versionSnapshot(
      terms,
      startOn,
      this.state.versions.length + 1,
      from,
      status,
      createdAt,
    );
    this.change(
      { ...this.state, versions: [...this.state.versions, next] },
      createdAt,
    );
  }

  private newest(): RecurrenceRuleVersionSnapshot {
    const newest = this.state.versions.at(-1);
    if (newest === undefined) {
      throw new InvalidRecurrenceRuleError(
        'A rule needs at least one version.',
      );
    }
    return newest;
  }

  private change(next: RecurrenceRuleSnapshot, at: Date): void {
    const updatedAt = validInstant(at);
    if (updatedAt.getTime() < this.state.updatedAt.getTime()) {
      throw new InvalidRecurrenceRuleError(
        'A rule change cannot precede the last one.',
      );
    }
    this.state = { ...next, updatedAt, version: this.state.version + 1 };
  }
}

function assertEffectiveFrom(
  from: CivilDate,
  startOn: CivilDate,
  previous: CivilDate | null,
): void {
  if (from.compare(startOn) < 0) {
    throw new InvalidRecurrenceRuleError(
      'A version cannot apply before the start date.',
    );
  }
  if (previous !== null && from.compare(previous) < 0) {
    throw new InvalidRecurrenceRuleError(
      'A version cannot apply before the newest version.',
    );
  }
}

function versionSnapshot(
  terms: RecurrenceTerms,
  startOn: CivilDate,
  number: number,
  effectiveFrom: CivilDate,
  status: RecurrenceVersionStatus,
  createdAt: Date,
): RecurrenceRuleVersionSnapshot {
  if (!recurrenceKinds.includes(terms.kind)) {
    throw new InvalidRecurrenceRuleError('Unknown recurrence kind.');
  }
  if (
    !(terms.amount instanceof Money) ||
    terms.amount.compare(zero(terms)) <= 0
  ) {
    throw new InvalidRecurrenceRuleError('The amount must be positive.');
  }
  if (typeof terms.mandatory !== 'boolean') {
    throw new InvalidRecurrenceRuleError('Mandatory must be true or false.');
  }
  if (
    terms.subscription !== undefined &&
    typeof terms.subscription !== 'boolean'
  ) {
    throw new InvalidRecurrenceRuleError('Subscription must be true or false.');
  }
  if (!recurrenceMissingDayPolicies.includes(terms.missingDayPolicy)) {
    throw new InvalidRecurrenceRuleError('Unknown missing day policy.');
  }
  assertSchedule(terms);
  if (terms.endOn !== null && terms.occurrenceCount !== null) {
    throw new InvalidRecurrenceRuleError(
      'A rule has an end date or an occurrence count, not both.',
    );
  }
  if (terms.endOn !== null && terms.endOn.compare(startOn) < 0) {
    throw new InvalidRecurrenceRuleError(
      'The end date cannot precede the start date.',
    );
  }
  if (
    terms.occurrenceCount !== null &&
    (!Number.isSafeInteger(terms.occurrenceCount) ||
      terms.occurrenceCount < 1 ||
      terms.occurrenceCount > MAX_RECURRENCE_OCCURRENCES)
  ) {
    throw new InvalidRecurrenceRuleError(
      'The occurrence count must be an integer from 1 to 9999.',
    );
  }
  if (terms.counterpartyId !== null && terms.counterpartyName !== null) {
    throw new InvalidRecurrenceRuleError(
      'A counterparty is either a registered one or free text, not both.',
    );
  }
  const categoryId = optionalId(terms.categoryId);
  const subcategoryId = optionalId(terms.subcategoryId);
  if (subcategoryId !== null && categoryId === null) {
    throw new InvalidRecurrenceRuleError('A subcategory needs its category.');
  }
  return {
    accountId: optionalId(terms.accountId),
    amount: terms.amount.toSnapshot(),
    categoryId,
    costCenterId: optionalId(terms.costCenterId),
    counterpartyId: optionalId(terms.counterpartyId),
    counterpartyName: optionalText(
      terms.counterpartyName,
      MAX_COUNTERPARTY_LENGTH,
      'counterparty name',
    ),
    createdAt,
    customUnit: terms.customUnit,
    description: requiredText(terms.description, MAX_DESCRIPTION_LENGTH),
    effectiveFrom: effectiveFrom.toString(),
    endOn: terms.endOn === null ? null : terms.endOn.toString(),
    frequency: terms.frequency,
    intervalCount: terms.intervalCount,
    kind: terms.kind,
    mandatory: terms.mandatory,
    missingDayPolicy: terms.missingDayPolicy,
    number,
    occurrenceCount: terms.occurrenceCount,
    status,
    subcategoryId,
    subscription: terms.subscription === true,
  };
}

/**
 * The schedule shape (frequency, interval, unit and missing-day policy) never
 * changes in a revision: the occurrence count is over one series index, so a
 * new step would restart it and exceed the configured count.
 */
function assertSameShape(
  current: RecurrenceRuleVersionSnapshot,
  terms: RecurrenceTerms,
): void {
  if (
    current.frequency !== terms.frequency ||
    current.intervalCount !== terms.intervalCount ||
    current.customUnit !== terms.customUnit ||
    current.missingDayPolicy !== terms.missingDayPolicy
  ) {
    throw new InvalidRecurrenceRuleError(
      'Para mudar a frequência, encerre a regra e crie outra.',
    );
  }
}

function assertSchedule(terms: RecurrenceTerms): void {
  if (!recurrenceFrequencies.includes(terms.frequency)) {
    throw new InvalidRecurrenceRuleError('Unknown recurrence frequency.');
  }
  if (
    !Number.isSafeInteger(terms.intervalCount) ||
    terms.intervalCount < 1 ||
    terms.intervalCount > MAX_RECURRENCE_INTERVAL
  ) {
    throw new InvalidRecurrenceRuleError(
      'The interval must be an integer from 1 to 999.',
    );
  }
  if (terms.frequency === 'custom') {
    if (
      terms.customUnit === null ||
      !recurrenceCustomUnits.includes(terms.customUnit)
    ) {
      throw new InvalidRecurrenceRuleError(
        'A custom recurrence needs a unit: day, week, month or year.',
      );
    }
    return;
  }
  if (terms.customUnit !== null) {
    throw new InvalidRecurrenceRuleError(
      'Only a custom recurrence has a unit.',
    );
  }
  if (terms.intervalCount !== 1) {
    throw new InvalidRecurrenceRuleError(
      'Only a custom recurrence has an interval other than 1.',
    );
  }
}

function termsFromSnapshot(
  item: RecurrenceRuleVersionSnapshot,
): RecurrenceTerms {
  return {
    accountId: item.accountId,
    amount: Money.restore(item.amount),
    categoryId: item.categoryId,
    costCenterId: item.costCenterId,
    counterpartyId: item.counterpartyId,
    counterpartyName: item.counterpartyName,
    customUnit: item.customUnit,
    description: item.description,
    endOn: item.endOn === null ? null : CivilDate.parse(item.endOn),
    frequency: item.frequency,
    intervalCount: item.intervalCount,
    kind: item.kind,
    mandatory: item.mandatory,
    missingDayPolicy: item.missingDayPolicy,
    occurrenceCount: item.occurrenceCount,
    subcategoryId: item.subcategoryId,
    subscription: item.subscription,
  };
}

function copyVersion(
  item: RecurrenceRuleVersionSnapshot,
): RecurrenceRuleVersionSnapshot {
  return {
    ...item,
    amount: { ...item.amount, currency: { ...item.amount.currency } },
    createdAt: new Date(item.createdAt.getTime()),
  };
}

function zero(terms: RecurrenceTerms): Money {
  return Money.fromMinorUnits(0n, terms.amount.currency);
}

/** Accepts only an IANA zone name the runtime knows, never an offset. */
export function isValidTimeZone(value: string): boolean {
  if (typeof value !== 'string') return false;
  const zone = value.trim();
  if (zone.length === 0 || zone.length > 64 || /^[+-]/u.test(zone)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function validTimeZone(value: string): string {
  if (!isValidTimeZone(value)) {
    throw new InvalidRecurrenceRuleError('An IANA time zone is required.');
  }
  return value.trim();
}

function optionalId(value: string | null): string | null {
  if (value === null) return null;
  const id = typeof value === 'string' ? value.trim() : '';
  if (id.length === 0) {
    throw new InvalidRecurrenceRuleError('A referenced id cannot be blank.');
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
    throw new InvalidRecurrenceRuleError(
      `The ${label} must have at most ${String(max)} characters.`,
    );
  }
  return text;
}

function requiredText(value: string, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) {
    throw new InvalidRecurrenceRuleError('The description is required.');
  }
  if (text.length > max) {
    throw new InvalidRecurrenceRuleError(
      `The description must have at most ${String(max)} characters.`,
    );
  }
  return text;
}

function required(value: string, field: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length === 0) {
    throw new InvalidRecurrenceRuleError(`The rule ${field} is required.`);
  }
  return text;
}

function validInstant(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidRecurrenceRuleError('Rule instants must be valid dates.');
  }
  return new Date(value.getTime());
}

import { CivilDate } from '../calendar/civil-date.js';
import { startOfCivilDay } from '../calendar/zoned-time.js';
import type { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import type { ForecastEvent } from './forecast-event.js';
import type { ForecastWindow } from './forecast-horizon.js';
import {
  decodeOccurrenceId,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  eventResolutionKey,
  recurrenceResolutionKey,
  type OccurrenceIdParts,
} from './occurrence-id.js';
import type {
  RecurrenceKind,
  RecurrenceRule,
  RecurrenceRuleVersionSnapshot,
} from './recurrence-rule.js';
import { scheduleOf } from './recurrence-schedule.js';

/**
 * Most occurrences one projection returns. A wider window answers
 * `ForecastWindowTooLargeError` instead of a truncated list, so the totals of
 * every accepted window are exact.
 */
export const MAX_PROJECTED_OCCURRENCES = 5000;
const LAST_DATE = CivilDate.of(9999, 12, 31);

export class ForecastWindowTooLargeError extends Error {
  public constructor(public readonly limit: number) {
    super(`The window has more than ${String(limit)} occurrences; narrow it.`);
    this.name = 'ForecastWindowTooLargeError';
  }
}

/** Where a projected occurrence comes from. */
export const projectionSourceKinds = ['recurrence', 'event'] as const;
export type ProjectionSourceKind = (typeof projectionSourceKinds)[number];

/**
 * An expected event computed on read (ADR-045). It is a hypothesis: it never
 * enters a balance, a realized invoice, a realized budget nor the current net
 * worth (INV-020), and Seshat Finance never executes it.
 */
export type ProjectedOccurrence = Readonly<{
  /** Stable opaque id: rule + version + civil date, or the event. */
  id: string;
  source: ProjectionSourceKind;
  /** Recurrence source only; null for an event. */
  ruleId: string | null;
  ruleVersion: number | null;
  /** Event source only; null for a recurrence. */
  eventId: string | null;
  scheduledOn: CivilDate;
  /** Exact due instant of an event that has one; null otherwise. */
  dueAt: Date | null;
  timeZone: string;
  kind: RecurrenceKind;
  amount: Money;
  description: string;
  mandatory: boolean;
  /**
   * Recurrence marked as a subscription (US-069); absent or false for an
   * event. Copied to the transaction when the occurrence is confirmed.
   */
  subscription?: boolean | undefined;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
}>;

/** Every source of the projection. Sprint 10: recurrences and events. */
export type ProjectionSources = Readonly<{
  recurrences: readonly RecurrenceRule[];
  events?: readonly ForecastEvent[] | undefined;
}>;

/**
 * Resolution keys of occurrences already resolved (US-062): rule + date for
 * a recurrence (any version), the event for an event. They are not
 * projected. See occurrenceResolutionKey.
 */
export type ResolvedOccurrenceIds = ReadonlySet<string>;

/**
 * The resolution key of a projected occurrence (rule + date, or event). The
 * date is the one in the id: a rescheduled occurrence (US-063) is shown on
 * its new date but keeps the identity of its original date.
 */
export function resolutionKeyOf(occurrence: ProjectedOccurrence): string {
  return occurrence.source === 'event'
    ? eventResolutionKey(occurrence.eventId ?? '')
    : recurrenceResolutionKey(
        occurrence.ruleId ?? '',
        originalScheduledOn(occurrence),
      );
}

/**
 * The civil date the occurrence was generated for: the date in its id. It
 * differs from `scheduledOn` only for a rescheduled recurrence occurrence.
 */
export function originalScheduledOn(
  occurrence: ProjectedOccurrence,
): CivilDate {
  if (occurrence.source !== 'recurrence') return occurrence.scheduledOn;
  const parts = decodeOccurrenceId(occurrence.id);
  return parts.source === 'recurrence'
    ? parts.scheduledOn
    : occurrence.scheduledOn;
}

/**
 * The occurrence moved to another civil date by the holder (US-063): same
 * id, so it is still resolved (and confirmed) at most once (INV-021).
 */
export function rescheduledProjected(
  occurrence: ProjectedOccurrence,
  on: CivilDate,
): ProjectedOccurrence {
  return { ...occurrence, scheduledOn: on };
}

/**
 * The instant an occurrence falls due (ADR-045): the exact due instant of an
 * event that has one, else the start of the civil day after `scheduledOn`
 * in the occurrence zone (DST-safe).
 */
export function occurrenceDueInstant(occurrence: ProjectedOccurrence): Date {
  return (
    occurrence.dueAt ??
    startOfCivilDay(occurrence.scheduledOn.addDays(1), occurrence.timeZone)
  );
}

/** Projected income and expense of one currency; never cross-currency. */
export type ForecastTotal = Readonly<{
  currency: Currency;
  income: Money;
  expense: Money;
}>;

/**
 * Projected occurrences of every source inside the window, ordered by date
 * and then id. Pure and deterministic: the same input yields the same output,
 * so reprocessing never duplicates an occurrence. More than `limit`
 * unresolved occurrences throw ForecastWindowTooLargeError, checked rule by
 * rule so an oversized window stops early.
 */
export function projectOccurrences(
  sources: ProjectionSources,
  window: ForecastWindow,
  resolutions: ResolvedOccurrenceIds = new Set<string>(),
  limit: number = MAX_PROJECTED_OCCURRENCES,
): readonly ProjectedOccurrence[] {
  const collected: ProjectedOccurrence[] = [];
  for (const rule of sources.recurrences) {
    for (const item of projectRecurrence(rule, window)) {
      if (!resolutions.has(resolutionKeyOf(item))) collected.push(item);
    }
    if (collected.length > limit) throw new ForecastWindowTooLargeError(limit);
  }
  for (const event of sources.events ?? []) {
    const item = projectEvent(event, window);
    if (item !== null && !resolutions.has(resolutionKeyOf(item))) {
      collected.push(item);
    }
    if (collected.length > limit) throw new ForecastWindowTooLargeError(limit);
  }
  return orderProjectedOccurrences(collected);
}

/**
 * The projected occurrence a decoded id names, or null when the id is not of
 * this rule, the date is not an occurrence (paused, skipped, out of the
 * series, after the end, trashed rule) or the encoded version is not the
 * version that owns that date. US-062 confirms only what this returns.
 */
export function resolveOccurrence(
  rule: RecurrenceRule,
  parts: OccurrenceIdParts,
): ProjectedOccurrence | null {
  if (parts.source !== 'recurrence') return null;
  const occurrence = resolveCurrentOccurrence(
    rule,
    parts.ruleId,
    parts.scheduledOn,
  );
  return occurrence?.ruleVersion === parts.ruleVersion ? occurrence : null;
}

/**
 * The occurrence of a rule on a civil date under the version that owns the
 * date now, or null when the rule does not occur that day (paused, skipped,
 * ended). A revise, pause or resume may have moved the date to a later
 * version since an id was issued; the date is still the same occurrence for
 * its resolution (INV-021).
 */
export function resolveCurrentOccurrence(
  rule: RecurrenceRule,
  ruleId: string,
  date: CivilDate,
): ProjectedOccurrence | null {
  if (ruleId !== rule.id || date.equals(LAST_DATE)) return null;
  const [occurrence] = scheduleOf(rule, {
    from: date,
    toExclusive: date.addDays(1),
  });
  if (occurrence?.date.equals(date) !== true) return null;
  const version = rule.versions[occurrence.ruleVersion - 1];
  return version === undefined ? null : fromVersion(rule, version, date);
}

/**
 * The projected occurrence of an active, dated future event, or null when
 * its due date is outside the window (an undated event is never in the
 * dated projection; it is listed with the events).
 */
export function projectEvent(
  event: ForecastEvent,
  window: ForecastWindow,
): ProjectedOccurrence | null {
  const due = event.due;
  if (
    event.lifecycle !== 'active' ||
    due === null ||
    due.on.compare(window.from) < 0 ||
    due.on.compare(window.toExclusive) >= 0
  ) {
    return null;
  }
  return fromEvent(event, due.on, due.at);
}

/**
 * Event counterpart of resolveOccurrence for US-062: the occurrence of an
 * active, dated event that the decoded id names, else null (other event,
 * archived, trashed or undated).
 */
export function resolveEventOccurrence(
  event: ForecastEvent,
  parts: OccurrenceIdParts,
): ProjectedOccurrence | null {
  if (parts.source !== 'event' || parts.eventId !== event.id) return null;
  const due = event.due;
  if (event.lifecycle !== 'active' || due === null) return null;
  return fromEvent(event, due.on, due.at);
}

/**
 * Merges occurrences of several sources: drops resolved and repeated ids and
 * orders them by date, then id (code-point order, locale independent).
 */
export function orderProjectedOccurrences(
  occurrences: readonly ProjectedOccurrence[],
  resolutions: ResolvedOccurrenceIds = new Set<string>(),
): readonly ProjectedOccurrence[] {
  const seen = new Set<string>();
  const unique = occurrences.filter((item) => {
    if (resolutions.has(resolutionKeyOf(item)) || seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    return true;
  });
  return unique.sort((left, right) => {
    const byDate = left.scheduledOn.compare(right.scheduledOn);
    if (byDate !== 0) return byDate;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
}

/** Totals per currency (code and scale), ordered by currency code. */
export function forecastTotals(
  occurrences: readonly ProjectedOccurrence[],
): readonly ForecastTotal[] {
  const totals = new Map<string, ForecastTotal>();
  for (const item of occurrences) {
    const currency = item.amount.currency;
    const key = `${currency.code}:${String(currency.minorUnitScale)}`;
    const zero = Money.fromMinorUnits(0n, currency);
    const current = totals.get(key) ?? {
      currency,
      expense: zero,
      income: zero,
    };
    totals.set(
      key,
      item.kind === 'income'
        ? { ...current, income: current.income.add(item.amount) }
        : { ...current, expense: current.expense.add(item.amount) },
    );
  }
  return [...totals.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, total]) => total);
}

function projectRecurrence(
  rule: RecurrenceRule,
  window: ForecastWindow,
): ProjectedOccurrence[] {
  const versions = rule.versions;
  return scheduleOf(rule, window).map((occurrence) => {
    const version = versions[occurrence.ruleVersion - 1];
    if (version?.number !== occurrence.ruleVersion) {
      throw new RangeError('The occurrence version is not in the rule.');
    }
    return fromVersion(rule, version, occurrence.date);
  });
}

function fromVersion(
  rule: RecurrenceRule,
  version: RecurrenceRuleVersionSnapshot,
  scheduledOn: CivilDate,
): ProjectedOccurrence {
  return {
    accountId: version.accountId,
    amount: Money.restore(version.amount),
    categoryId: version.categoryId,
    costCenterId: version.costCenterId,
    counterpartyId: version.counterpartyId,
    counterpartyName: version.counterpartyName,
    description: version.description,
    dueAt: null,
    eventId: null,
    id: encodeRecurrenceOccurrenceId(rule.id, version.number, scheduledOn),
    kind: version.kind,
    mandatory: version.mandatory,
    ruleId: rule.id,
    ruleVersion: version.number,
    scheduledOn,
    source: 'recurrence',
    subcategoryId: version.subcategoryId,
    subscription: version.subscription,
    timeZone: rule.timeZone,
  };
}

function fromEvent(
  event: ForecastEvent,
  scheduledOn: CivilDate,
  dueAt: Date | null,
): ProjectedOccurrence {
  const terms = event.terms();
  return {
    accountId: terms.accountId,
    amount: terms.amount,
    categoryId: terms.categoryId,
    costCenterId: terms.costCenterId,
    counterpartyId: terms.counterpartyId,
    counterpartyName: terms.counterpartyName,
    description: terms.description,
    dueAt,
    eventId: event.id,
    id: encodeEventOccurrenceId(event.id),
    kind: terms.kind,
    mandatory: terms.mandatory,
    ruleId: null,
    ruleVersion: null,
    scheduledOn,
    source: 'event',
    subcategoryId: terms.subcategoryId,
    timeZone: event.timeZone,
  };
}

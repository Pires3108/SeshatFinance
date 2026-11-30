import { CivilDate } from '../calendar/civil-date.js';
import type {
  RecurrenceRule,
  RecurrenceRuleVersionSnapshot,
} from './recurrence-rule.js';

/** Half-open civil-date window `[from, toExclusive)`. */
export type RecurrenceWindow = Readonly<{
  from: CivilDate;
  toExclusive: CivilDate;
}>;

/**
 * A projected date of a rule. `index` is n in "start + n × step", and the
 * stable identity of the occurrence is rule + `ruleVersion` + `date`
 * (ADR-045).
 */
export type RecurrenceOccurrence = Readonly<{
  date: CivilDate;
  ruleVersion: number;
  index: number;
}>;

const DAY_MS = 86_400_000;
const LAST_DATE = CivilDate.of(9999, 12, 31);

type Step = Readonly<{ unit: 'day' | 'month'; size: number }>;

/**
 * Projected occurrences of a rule inside the window, in date order.
 *
 * - Every date is computed from the anchor (start + n × step), never from the
 *   previous occurrence, so a monthly rule of the 31st returns to the 31st in
 *   March after February.
 * - Limits are inclusive: the start date is occurrence n = 0, the end date
 *   counts when it falls on the series, and a count N keeps indexes 0…N−1.
 * - The count is over the series index n. A date omitted by the `skip`
 *   policy and a date inside a pause both consume their index, so the end of
 *   the series does not depend on pauses or short months.
 * - A date belongs to the version with the greatest effective date not after
 *   it; a paused version projects nothing.
 * - A trashed rule projects nothing; an ended rule nothing after its end.
 *
 * Projections never touch balances (INV-020): this is a pure calculation.
 */
export function scheduleOf(
  rule: RecurrenceRule,
  window: RecurrenceWindow,
): readonly RecurrenceOccurrence[] {
  if (rule.lifecycle === 'trashed') return [];
  const startOn = rule.startOn;
  const from = later(window.from, startOn);
  let to = window.toExclusive;
  const endedOn = rule.endedOn;
  if (endedOn !== null) to = earlier(to, dayAfter(endedOn));
  if (from.compare(to) >= 0) return [];
  const versions = rule.versions;
  const result: RecurrenceOccurrence[] = [];
  versions.forEach((version, position) => {
    if (version.status === 'paused') return;
    const next = versions[position + 1];
    const segmentFrom = later(from, CivilDate.parse(version.effectiveFrom));
    const segmentTo =
      next === undefined
        ? to
        : earlier(to, CivilDate.parse(next.effectiveFrom));
    if (segmentFrom.compare(segmentTo) >= 0) return;
    result.push(...series(startOn, version, segmentFrom, segmentTo));
  });
  return result;
}

/** Projected dates of a rule inside the window, in order. */
export function occurrencesOf(
  rule: RecurrenceRule,
  window: RecurrenceWindow,
): CivilDate[] {
  return scheduleOf(rule, window).map((item) => item.date);
}

/** Whether the civil date is a projected occurrence of the rule. */
export function isOccurrence(rule: RecurrenceRule, date: CivilDate): boolean {
  return (
    scheduleOf(rule, { from: date, toExclusive: dayAfter(date) }).length === 1
  );
}

/** The first `limit` occurrences from `from` within `months` months. */
export function nextOccurrencesOf(
  rule: RecurrenceRule,
  from: CivilDate,
  limit: number,
  months = 12,
): CivilDate[] {
  return occurrencesOf(rule, {
    from,
    toExclusive: from.addMonthsClamped(months, from.day),
  }).slice(0, Math.max(0, limit));
}

function series(
  anchor: CivilDate,
  version: RecurrenceRuleVersionSnapshot,
  from: CivilDate,
  toExclusive: CivilDate,
): RecurrenceOccurrence[] {
  const step = stepOf(version);
  const endOn = version.endOn === null ? null : CivilDate.parse(version.endOn);
  const count = version.occurrenceCount;
  const result: RecurrenceOccurrence[] = [];
  const first =
    step.unit === 'day'
      ? Math.ceil(daysBetween(anchor, from) / step.size)
      : Math.floor(monthsBetween(anchor, from) / step.size);
  for (let index = Math.max(0, first); ; index += 1) {
    if (count !== null && index >= count) break;
    const candidate = dateAt(anchor, step, index, version);
    if (candidate === 'beyond') break;
    if (candidate.monthStart.compare(toExclusive) >= 0) break;
    const date = candidate.date;
    if (date === null || date.compare(from) < 0) continue;
    if (date.compare(toExclusive) >= 0) break;
    if (endOn !== null && date.compare(endOn) > 0) break;
    result.push({ date, index, ruleVersion: version.number });
  }
  return result;
}

type Candidate = Readonly<{ date: CivilDate | null; monthStart: CivilDate }>;

function dateAt(
  anchor: CivilDate,
  step: Step,
  index: number,
  version: RecurrenceRuleVersionSnapshot,
): Candidate | 'beyond' {
  if (step.unit === 'day') {
    const offset = index * step.size;
    if (offset > daysBetween(anchor, LAST_DATE)) return 'beyond';
    const date = anchor.addDays(offset);
    return { date, monthStart: date };
  }
  const monthIndex = anchor.year * 12 + (anchor.month - 1) + index * step.size;
  const year = Math.floor(monthIndex / 12);
  const month = (monthIndex % 12) + 1;
  if (year > LAST_DATE.year) return 'beyond';
  const monthStart = CivilDate.of(year, month, 1);
  if (anchor.day <= CivilDate.daysInMonth(year, month)) {
    return { date: CivilDate.of(year, month, anchor.day), monthStart };
  }
  return {
    date:
      version.missingDayPolicy === 'skip'
        ? null
        : CivilDate.ofClampedDay(year, month, anchor.day),
    monthStart,
  };
}

function stepOf(version: RecurrenceRuleVersionSnapshot): Step {
  switch (version.frequency) {
    case 'daily':
      return { size: 1, unit: 'day' };
    case 'weekly':
      return { size: 7, unit: 'day' };
    case 'biweekly':
      return { size: 14, unit: 'day' };
    case 'monthly':
      return { size: 1, unit: 'month' };
    case 'yearly':
      return { size: 12, unit: 'month' };
    case 'custom':
      switch (version.customUnit) {
        case 'day':
          return { size: version.intervalCount, unit: 'day' };
        case 'week':
          return { size: 7 * version.intervalCount, unit: 'day' };
        case 'month':
          return { size: version.intervalCount, unit: 'month' };
        case 'year':
          return { size: 12 * version.intervalCount, unit: 'month' };
        case null:
          throw new RangeError('A custom recurrence needs a unit.');
      }
  }
}

function daysBetween(from: CivilDate, to: CivilDate): number {
  return Math.round(to.compare(from) / DAY_MS);
}

function monthsBetween(from: CivilDate, to: CivilDate): number {
  return to.year * 12 + to.month - (from.year * 12 + from.month);
}

function dayAfter(date: CivilDate): CivilDate {
  return date.equals(LAST_DATE) ? LAST_DATE : date.addDays(1);
}

function later(left: CivilDate, right: CivilDate): CivilDate {
  return left.compare(right) >= 0 ? left : right;
}

function earlier(left: CivilDate, right: CivilDate): CivilDate {
  return left.compare(right) <= 0 ? left : right;
}

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { civilDateAt, startOfCivilDay } from '../calendar/zoned-time.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  calculateAccountBalance,
  Transaction,
} from '../transactions/transaction.js';
import {
  dueInstantOf,
  ForecastEvent,
  forecastEventStatus,
  type ForecastEventDue,
  type ForecastEventTerms,
} from './forecast-event.js';
import {
  assertWithinHorizon,
  forecastHorizon,
  InvalidForecastWindowError,
} from './forecast-horizon.js';
import {
  decodeOccurrenceId,
  encodeRecurrenceOccurrenceId,
  occurrenceResolutionKey,
  recurrenceResolutionKey,
} from './occurrence-id.js';
import {
  assertRescheduleDate,
  InvalidRescheduleDateError,
} from './occurrence-resolution.js';
import {
  classifyDue,
  isArchiveDue,
  OPTIONAL_ARCHIVE_PERSIST_MS,
  OPTIONAL_EXPIRY_MS,
} from './overdue.js';
import {
  forecastTotals,
  occurrenceDueInstant,
  projectOccurrences,
  resolutionKeyOf,
  type ProjectedOccurrence,
} from './projection.js';
import {
  RecurrenceRule,
  type RecurrenceCustomUnit,
  type RecurrenceFrequency,
  type RecurrenceMissingDayPolicy,
  type RecurrenceTerms,
} from './recurrence-rule.js';
import { scheduleOf } from './recurrence-schedule.js';

/**
 * Sprint 10 properties (US-064, ADR-045): INV-023 (every projected date is
 * in `[today, today + 12 months)` for any clock and IANA zone), INV-020 (the
 * current balance never depends on what is projected), INV-024 (an
 * obligation is never archived by time, an undated event never expires) and
 * INV-021 (one resolution key per rule and civil date, whatever revisions,
 * pauses and resumes happened). Clocks are always injected.
 */
const brl = Currency.create('BRL', 2);
const created = new Date('2000-01-01T00:00:00.000Z');
const DAY_MS = 86_400_000;

/** DST zones included: São Paulo (until 2019), New York, London, Lord Howe (30 min). */
const zones = [
  'America/Sao_Paulo',
  'America/New_York',
  'Europe/London',
  'Australia/Lord_Howe',
  'UTC',
  'Asia/Tokyo',
  'Asia/Kolkata',
] as const;
const zone = fc.constantFrom(...zones);

/** Clocks from 2000 to 2100: leap 2000, common 2100 and every DST rule. */
const clock = fc.date({
  max: new Date('2100-12-31T23:59:59.999Z'),
  min: new Date('2000-01-01T00:00:00.000Z'),
  noInvalidDate: true,
});

/** Civil dates next to DST changes of the sampled zones, plus 29/02. */
const dstDates = [
  '2018-11-03',
  '2018-11-04',
  '2019-02-16',
  '2019-02-17',
  '2027-03-13',
  '2027-03-14',
  '2027-03-27',
  '2027-03-28',
  '2027-04-03',
  '2027-10-02',
  '2027-10-30',
  '2027-10-31',
  '2027-11-06',
  '2027-11-07',
  '2028-02-29',
].map((value) => CivilDate.parse(value));

const civilDate = fc.oneof(
  fc
    .integer({ max: 36_524, min: 0 })
    .map((days) => CivilDate.of(2000, 1, 1).addDays(days)),
  fc.constantFrom(...dstDates),
);

const frequencies: readonly RecurrenceFrequency[] = [
  'daily',
  'weekly',
  'biweekly',
  'monthly',
  'yearly',
  'custom',
];
const units: readonly RecurrenceCustomUnit[] = ['day', 'week', 'month', 'year'];

type Shape = Readonly<{
  frequency: RecurrenceFrequency;
  customUnit: RecurrenceCustomUnit | null;
  intervalCount: number;
  missingDayPolicy: RecurrenceMissingDayPolicy;
}>;

const shape: fc.Arbitrary<Shape> = fc
  .record({
    frequency: fc.constantFrom(...frequencies),
    interval: fc.integer({ max: 36, min: 1 }),
    missingDayPolicy: fc.constantFrom<RecurrenceMissingDayPolicy>(
      'last-valid-day',
      'skip',
    ),
    unit: fc.constantFrom(...units),
  })
  .map(({ frequency, interval, missingDayPolicy, unit }) =>
    frequency === 'custom'
      ? {
          customUnit: unit,
          frequency,
          intervalCount: interval,
          missingDayPolicy,
        }
      : { customUnit: null, frequency, intervalCount: 1, missingDayPolicy },
  );

type Limit =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'count'; count: number }>
  | Readonly<{ kind: 'end'; days: number }>;

const limit: fc.Arbitrary<Limit> = fc.oneof(
  fc.constant<Limit>({ kind: 'none' }),
  fc
    .integer({ max: 400, min: 1 })
    .map((count): Limit => ({ count, kind: 'count' })),
  fc
    .integer({ max: 2000, min: 0 })
    .map((days): Limit => ({ days, kind: 'end' })),
);

type RuleSpec = Readonly<{
  shape: Shape;
  limit: Limit;
  /** Start relative to today, in days. */
  startOffset: number;
  kind: 'income' | 'expense';
  minor: bigint;
  mandatory: boolean;
}>;

const ruleSpec: fc.Arbitrary<RuleSpec> = fc.record({
  kind: fc.constantFrom<'income' | 'expense'>('income', 'expense'),
  limit,
  mandatory: fc.boolean(),
  minor: fc.bigInt({ max: 10n ** 9n, min: 1n }),
  shape,
  startOffset: fc.integer({ max: 800, min: -3000 }),
});

/** A counted rule: pauses must not extend its series. */
const countedRuleSpec: fc.Arbitrary<RuleSpec> = fc
  .tuple(ruleSpec, fc.integer({ max: 40, min: 1 }))
  .map(([spec, count]) => ({ ...spec, limit: { count, kind: 'count' } }));

/** Start dates that stress the anchor: 29/02 and the 29th to the 31st. */
const anchorDate = fc.oneof(
  civilDate,
  fc.integer({ max: 24, min: 0 }).map((k) => CivilDate.of(2000 + 4 * k, 2, 29)),
  fc
    .record({
      day: fc.integer({ max: 31, min: 29 }),
      month: fc.constantFrom(1, 3, 5, 7, 8, 10, 12),
      year: fc.integer({ max: 2099, min: 2000 }),
    })
    .map(({ day, month, year }) => CivilDate.of(year, month, day)),
);

function ruleId(index: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, '0')}`;
}

function termsOf(spec: RuleSpec, startOn: CivilDate): RecurrenceTerms {
  return {
    ...spec.shape,
    accountId: null,
    amount: Money.fromMinorUnits(spec.minor, brl),
    categoryId: null,
    costCenterId: null,
    counterpartyId: null,
    counterpartyName: null,
    description: 'Regra',
    endOn: spec.limit.kind === 'end' ? startOn.addDays(spec.limit.days) : null,
    kind: spec.kind,
    mandatory: spec.mandatory,
    occurrenceCount: spec.limit.kind === 'count' ? spec.limit.count : null,
    subcategoryId: null,
  };
}

function buildRule(
  spec: RuleSpec,
  index: number,
  today: CivilDate,
  timeZone: string,
): RecurrenceRule {
  const startOn = today.addDays(spec.startOffset);
  return RecurrenceRule.create({
    createdAt: created,
    id: ruleId(index),
    ownerId: 'owner-id',
    startOn,
    terms: termsOf(spec, startOn),
    timeZone,
  });
}

/**
 * Independent model of ADR-045: occurrence n is start + n × step, counted
 * from the anchor; a missing day is the last valid day or omitted (still
 * consuming n); the end date and the count are inclusive.
 */
function reference(
  spec: RuleSpec,
  startOn: CivilDate,
  toExclusive: CivilDate,
): string[] {
  const { customUnit, frequency, intervalCount, missingDayPolicy } = spec.shape;
  const days =
    frequency === 'daily'
      ? 1
      : frequency === 'weekly'
        ? 7
        : frequency === 'biweekly'
          ? 14
          : customUnit === 'day'
            ? intervalCount
            : customUnit === 'week'
              ? 7 * intervalCount
              : null;
  const months =
    frequency === 'monthly'
      ? 1
      : frequency === 'yearly'
        ? 12
        : customUnit === 'month'
          ? intervalCount
          : customUnit === 'year'
            ? 12 * intervalCount
            : null;
  const endOn =
    spec.limit.kind === 'end' ? startOn.addDays(spec.limit.days) : null;
  const count = spec.limit.kind === 'count' ? spec.limit.count : Infinity;
  const result: string[] = [];
  for (let n = 0; n < count; n += 1) {
    let date: CivilDate | null;
    if (days !== null) {
      date = startOn.addDays(n * days);
    } else {
      const index = startOn.year * 12 + startOn.month - 1 + n * (months ?? 1);
      const year = Math.floor(index / 12);
      const month = (index % 12) + 1;
      if (CivilDate.of(year, month, 1).compare(toExclusive) >= 0) break;
      const last = CivilDate.daysInMonth(year, month);
      date =
        startOn.day <= last
          ? CivilDate.of(year, month, startOn.day)
          : missingDayPolicy === 'skip'
            ? null
            : CivilDate.of(year, month, last);
    }
    if (date === null) continue;
    if (date.compare(toExclusive) >= 0) break;
    if (endOn !== null && date.compare(endOn) > 0) break;
    result.push(date.toString());
  }
  return result;
}

const net = (items: readonly ProjectedOccurrence[]): bigint =>
  items.reduce(
    (total, item) =>
      total +
      (item.kind === 'income'
        ? item.amount.toMinorUnits()
        : -item.amount.toMinorUnits()),
    0n,
  );

describe('Sprint 10 properties (US-064, ADR-045)', () => {
  it('INV-023: every projected date is in [today, today + 12 months) for any clock and zone', () => {
    fc.assert(
      fc.property(
        clock,
        zone,
        fc.array(ruleSpec, { maxLength: 4, minLength: 1 }),
        (now, timeZone, specs) => {
          const today = civilDateAt(now, timeZone);
          // "Today" is the civil date of the clock in the holder zone.
          expect(
            startOfCivilDay(today, timeZone).getTime(),
          ).toBeLessThanOrEqual(now.getTime());
          expect(
            startOfCivilDay(today.addDays(1), timeZone).getTime(),
          ).toBeGreaterThan(now.getTime());

          const horizon = forecastHorizon(today);
          const end = horizon.toExclusive;
          expect(horizon.from.equals(today)).toBe(true);
          expect(
            end.year * 12 + end.month - (today.year * 12 + today.month),
          ).toBe(12);
          expect(end.day).toBe(
            Math.min(today.day, CivilDate.daysInMonth(end.year, end.month)),
          );
          // The end itself is excluded: a window one day longer is refused.
          expect(() => {
            assertWithinHorizon(
              { from: today, toExclusive: end.addDays(1) },
              horizon,
            );
          }).toThrow(InvalidForecastWindowError);

          const rules = specs.map((spec, index) =>
            buildRule(spec, index, today, timeZone),
          );
          const items = projectOccurrences({ recurrences: rules }, horizon);
          for (const item of items) {
            expect(item.scheduledOn.compare(today)).toBeGreaterThanOrEqual(0);
            expect(item.scheduledOn.compare(end)).toBeLessThan(0);
            // The civil day of the occurrence ends in its zone, not in UTC.
            const due = occurrenceDueInstant(item).getTime();
            expect(
              civilDateAt(new Date(due - 1), timeZone).equals(item.scheduledOn),
            ).toBe(true);
            expect(
              civilDateAt(new Date(due), timeZone).equals(
                item.scheduledOn.addDays(1),
              ),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 60 },
    );
  }, 20_000);

  it('INV-020: the current balance never depends on the projected occurrences', () => {
    fc.assert(
      fc.property(
        clock,
        zone,
        fc.array(ruleSpec, { maxLength: 3, minLength: 1 }),
        fc.array(
          fc.record({
            income: fc.boolean(),
            minor: fc.bigInt({ max: 10n ** 9n, min: 1n }),
          }),
          { maxLength: 6 },
        ),
        fc.bigInt({ max: 10n ** 12n, min: -(10n ** 12n) }),
        fc.array(fc.boolean(), { maxLength: 60 }),
        (now, timeZone, specs, entries, initialMinor, picks) => {
          const today = civilDateAt(now, timeZone);
          const horizon = forecastHorizon(today);
          const initial = Money.fromMinorUnits(initialMinor, brl);
          const recorded = entries.map((entry, index) =>
            Transaction.create({
              accountId: 'account-id',
              amount: Money.fromMinorUnits(entry.minor, brl),
              createdAt: now,
              description: null,
              id: `transaction-${String(index)}`,
              kind: entry.income ? 'income' : 'expense',
              occurredAt: now,
              ownerId: 'owner-id',
            }),
          );
          const before = calculateAccountBalance(initial, recorded);

          const rules = specs.map((spec, index) =>
            buildRule(spec, index, today, timeZone),
          );
          const projected = projectOccurrences({ recurrences: rules }, horizon);
          forecastTotals(projected);
          // Reading the projection changes nothing in the balance.
          expect(
            calculateAccountBalance(initial, recorded).equals(before),
          ).toBe(true);

          // The holder declares some occurrences: each becomes one entry.
          const confirmed = projected.filter(
            (_, index) => picks[index] === true,
          );
          const declared = confirmed.map((item, index) =>
            Transaction.create({
              accountId: 'account-id',
              amount: item.amount,
              createdAt: now,
              description: item.description,
              id: `declared-${String(index)}`,
              kind: item.kind,
              occurredAt: now,
              ownerId: 'owner-id',
            }),
          );
          const resolved = new Set(confirmed.map(resolutionKeyOf));
          const after = calculateAccountBalance(initial, [
            ...recorded,
            ...declared,
          ]);
          const remaining = projectOccurrences(
            { recurrences: rules },
            horizon,
            resolved,
          );

          // Only declared entries move the balance, by their own amount.
          expect(after.toMinorUnits() - before.toMinorUnits()).toBe(
            net(confirmed),
          );
          // A confirmed occurrence leaves the projection: each expected
          // amount is counted once, as realized or as projected.
          expect(
            remaining.some((item) => resolved.has(resolutionKeyOf(item))),
          ).toBe(false);
          expect(remaining).toHaveLength(projected.length - confirmed.length);
          expect(after.toMinorUnits() + net(remaining)).toBe(
            before.toMinorUnits() + net(projected),
          );
        },
      ),
      { numRuns: 60 },
    );
  });

  it('INV-024: an obligation is never archived and an undated event never expires, for any clock', () => {
    const offset = fc.oneof(
      fc.integer({ max: 10, min: -10 }),
      fc.integer({ max: 10, min: -10 }).map((ms) => OPTIONAL_EXPIRY_MS + ms),
      fc
        .integer({ max: 10, min: -10 })
        .map((ms) => OPTIONAL_ARCHIVE_PERSIST_MS + ms),
      fc.integer({ max: 3650 * DAY_MS, min: -3650 * DAY_MS }),
    );
    fc.assert(
      fc.property(clock, offset, fc.boolean(), (due, delta, mandatory) => {
        const now = new Date(due.getTime() + delta);
        const status = classifyDue({ dueInstant: due, mandatory, now });
        const archive = isArchiveDue({ dueInstant: due, mandatory, now });
        expect(status === 'upcoming').toBe(delta < 0);
        if (mandatory) {
          expect(status).not.toBe('expired');
          expect(archive).toBe(false);
        } else {
          // Elapsed time and `>=`: the state changes at the exact instant.
          expect(status === 'expired').toBe(delta >= OPTIONAL_EXPIRY_MS);
          expect(archive).toBe(delta >= OPTIONAL_ARCHIVE_PERSIST_MS);
        }
        for (const undatedMandatory of [true, false]) {
          const undated = {
            dueInstant: null,
            mandatory: undatedMandatory,
            now,
          };
          expect(classifyDue(undated)).toBe('undated');
          expect(isArchiveDue(undated)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('INV-024 and RF-061: a dated event falls due at the end of its local day and expires 48 elapsed hours later', () => {
    const terms = (mandatory: boolean): ForecastEventTerms => ({
      accountId: null,
      amount: Money.fromDecimal('100.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: null,
      description: 'Evento',
      kind: 'income',
      mandatory,
      subcategoryId: null,
    });
    fc.assert(
      fc.property(
        civilDate,
        zone,
        fc.boolean(),
        fc.option(fc.double({ max: 1, min: 0, noNaN: true }), { nil: null }),
        fc.integer({ max: 3, min: -3 }),
        (on, timeZone, mandatory, fraction, ms) => {
          const dayStart = startOfCivilDay(on, timeZone).getTime();
          const nextStart = startOfCivilDay(on.addDays(1), timeZone).getTime();
          const at =
            fraction === null
              ? null
              : new Date(
                  dayStart +
                    Math.floor(fraction * (nextStart - dayStart - 1000)),
                );
          const due: ForecastEventDue = { at, on };
          const event = ForecastEvent.create({
            createdAt: created,
            due,
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            ownerId: 'owner-id',
            terms: terms(mandatory),
            timeZone,
            today: on,
          });
          const dueAt = dueInstantOf(due, timeZone)?.getTime() ?? Number.NaN;
          // A civil date falls due at the start of the next local day.
          expect(dueAt).toBe(at?.getTime() ?? nextStart);
          const statusAt = (instant: number): string =>
            forecastEventStatus(event, new Date(instant));
          expect(statusAt(dueAt - 1)).toBe('upcoming');
          expect(statusAt(dueAt)).toBe('overdue');
          const graceEnd = dueAt + OPTIONAL_EXPIRY_MS;
          expect(statusAt(graceEnd + ms)).toBe(
            mandatory || ms < 0 ? 'overdue' : 'expired',
          );
          expect(statusAt(dueAt + 10 * 365 * DAY_MS)).toBe(
            mandatory ? 'overdue' : 'expired',
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it('INV-021: one resolution key per rule and civil date under any revisions, pauses and resumes', () => {
    const operation = fc.record({
      days: fc.integer({ max: 120, min: 0 }),
      kind: fc.constantFrom('revise', 'pause', 'resume'),
      minor: fc.bigInt({ max: 10n ** 9n, min: 1n }),
    });
    fc.assert(
      fc.property(
        fc.oneof(countedRuleSpec, ruleSpec),
        zone,
        fc.array(operation, { maxLength: 8 }),
        fc.integer({ max: 20, min: 0 }),
        (spec, timeZone, operations, resolvedCount) => {
          const startOn = CivilDate.of(2026, 1, 1).addDays(
            spec.startOffset + 3000,
          );
          const window = {
            from: startOn,
            toExclusive: startOn.addDays(1200),
          };
          const id = ruleId(1);
          const original = RecurrenceRule.create({
            createdAt: created,
            id,
            ownerId: 'owner-id',
            startOn,
            terms: termsOf(spec, startOn),
            timeZone,
          });
          const before = projectOccurrences(
            { recurrences: [original] },
            window,
          );
          const resolved = new Set(
            before.slice(0, resolvedCount).map(resolutionKeyOf),
          );

          const rule = RecurrenceRule.restore(original.toSnapshot());
          let from = startOn;
          let paused = false;
          operations.forEach((step, index) => {
            from = from.addDays(step.days);
            const at = new Date(created.getTime() + (index + 1) * 1000);
            if (step.kind === 'revise') {
              rule.revise(
                from,
                {
                  ...rule.latestTerms(),
                  amount: Money.fromMinorUnits(step.minor, brl),
                },
                at,
              );
            } else if (paused) {
              rule.resume(from, at);
              paused = false;
            } else {
              rule.pause(from, at);
              paused = true;
            }
          });

          const schedule = scheduleOf(rule, window);
          const listedDates = new Set(
            schedule.map((item) => item.date.toString()),
          );
          const originalDates = new Set(
            scheduleOf(original, window).map((item) => item.date.toString()),
          );
          // Each civil date belongs to one active version and is listed once.
          for (const [index, item] of schedule.entries()) {
            const previous = schedule[index - 1];
            if (previous !== undefined) {
              expect(previous.date.compare(item.date)).toBeLessThan(0);
            }
            expect(originalDates.has(item.date.toString())).toBe(true);
            const owner = rule.versionOn(item.date);
            expect(owner?.number).toBe(item.ruleVersion);
            expect(owner?.status).toBe('active');
          }
          for (const value of originalDates) {
            const date = CivilDate.parse(value);
            const listed = listedDates.has(value);
            expect(listed).toBe(rule.versionOn(date)?.status === 'active');
          }
          // The count covers the whole series, pauses included.
          if (spec.limit.kind === 'count') {
            expect(schedule.length).toBeLessThanOrEqual(spec.limit.count);
          }

          // Keys ignore the version: any id issued for a date names the
          // same key, so a date resolved before the changes stays resolved.
          const after = projectOccurrences({ recurrences: [rule] }, window);
          const keys = after.map(resolutionKeyOf);
          expect(new Set(keys).size).toBe(keys.length);
          for (const item of after) {
            const key = recurrenceResolutionKey(id, item.scheduledOn);
            expect(resolutionKeyOf(item)).toBe(key);
            for (const version of rule.versions) {
              const otherId = encodeRecurrenceOccurrenceId(
                id,
                version.number,
                item.scheduledOn,
              );
              expect(occurrenceResolutionKey(decodeOccurrenceId(otherId))).toBe(
                key,
              );
            }
          }
          const pending = projectOccurrences(
            { recurrences: [rule] },
            window,
            resolved,
          );
          expect(
            pending.some((item) => resolved.has(resolutionKeyOf(item))),
          ).toBe(false);
          expect(pending).toHaveLength(
            after.filter((item) => !resolved.has(resolutionKeyOf(item))).length,
          );
        },
      ),
      { numRuns: 50 },
    );
  });

  it('RF-036: every date is start + n × step from the anchor, with inclusive limits', () => {
    fc.assert(
      fc.property(anchorDate, ruleSpec, (startOn, spec) => {
        const rule = RecurrenceRule.create({
          createdAt: created,
          id: ruleId(2),
          ownerId: 'owner-id',
          startOn,
          terms: termsOf(spec, startOn),
          timeZone: 'UTC',
        });
        const toExclusive = startOn.addDays(1500);
        const actual = scheduleOf(rule, { from: startOn, toExclusive }).map(
          (item) => item.date.toString(),
        );
        const expected = reference(spec, startOn, toExclusive);
        expect(actual).toEqual(expected);
        if (spec.limit.kind === 'count') {
          expect(actual.length).toBeLessThanOrEqual(spec.limit.count);
        }
        const { customUnit, frequency } = spec.shape;
        if (
          frequency === 'weekly' ||
          frequency === 'biweekly' ||
          customUnit === 'week'
        ) {
          for (const value of actual) {
            expect(CivilDate.parse(value).isoWeekday).toBe(startOn.isoWeekday);
          }
        }
      }),
      { numRuns: 150 },
    );
  });

  it('RNF-005: dates and due instants do not depend on the process time zone', () => {
    const original = process.env.TZ;
    const offsetIn = (tz: string): number => {
      process.env.TZ = tz;
      return new Date(Date.UTC(2027, 0, 15)).getTimezoneOffset();
    };
    try {
      // The process zone really changes inside this worker.
      expect(offsetIn('Pacific/Kiritimati')).not.toBe(
        offsetIn('America/Los_Angeles'),
      );
      fc.assert(
        fc.property(
          clock,
          zone,
          fc.array(ruleSpec, { maxLength: 3, minLength: 1 }),
          (now, timeZone, specs) => {
            const run = (tz: string): string[] => {
              process.env.TZ = tz;
              const today = civilDateAt(now, timeZone);
              const rules = specs.map((spec, index) =>
                buildRule(spec, index, today, timeZone),
              );
              return projectOccurrences(
                { recurrences: rules },
                forecastHorizon(today),
              ).map(
                (item) =>
                  `${item.id} ${occurrenceDueInstant(item).toISOString()}`,
              );
            };
            expect(run('Pacific/Kiritimati')).toEqual(
              run('America/Los_Angeles'),
            );
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it('RF-063: a reschedule date is accepted only in [today, today + 12 months)', () => {
    fc.assert(
      fc.property(
        civilDate,
        fc.integer({ max: 400, min: -400 }),
        (today, days) => {
          const on = today.addDays(days);
          const horizon = forecastHorizon(today);
          const inside =
            on.compare(today) >= 0 && on.compare(horizon.toExclusive) < 0;
          if (inside) {
            expect(() => {
              assertRescheduleDate(on, today);
            }).not.toThrow();
          } else {
            expect(() => {
              assertRescheduleDate(on, today);
            }).toThrow(InvalidRescheduleDateError);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

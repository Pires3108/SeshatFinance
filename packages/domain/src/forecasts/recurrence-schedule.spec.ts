import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  InvalidRecurrenceRuleError,
  RecurrenceRule,
  type RecurrenceTerms,
} from './recurrence-rule.js';
import {
  isOccurrence,
  nextOccurrencesOf,
  occurrencesOf,
  scheduleOf,
} from './recurrence-schedule.js';

const brl = Currency.create('BRL', 2);
const created = new Date('2026-11-30T12:00:00.000Z');
const later = new Date('2026-12-01T12:00:00.000Z');
const d = (value: string): CivilDate => CivilDate.parse(value);

const monthly: RecurrenceTerms = {
  accountId: null,
  amount: Money.fromDecimal('1500.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  customUnit: null,
  description: 'Aluguel',
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  kind: 'expense',
  mandatory: true,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: null,
  subcategoryId: null,
};

function rule(
  startOn: string,
  terms: Partial<RecurrenceTerms> = {},
  timeZone = 'America/Sao_Paulo',
): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: created,
    id: 'rule-id',
    ownerId: 'owner-id',
    startOn: d(startOn),
    terms: { ...monthly, ...terms },
    timeZone,
  });
}

function dates(
  target: RecurrenceRule,
  from: string,
  toExclusive: string,
): string[] {
  return occurrencesOf(target, {
    from: d(from),
    toExclusive: d(toExclusive),
  }).map((item) => item.toString());
}

describe('recurrence schedule (US-059, ADR-045)', () => {
  it('uses the last valid day of February for a monthly rule on the 31st and returns to the 31st', () => {
    expect(dates(rule('2027-01-31'), '2027-01-01', '2027-06-01')).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
      '2027-05-31',
    ]);
    expect(dates(rule('2028-01-31'), '2028-02-01', '2028-03-01')).toEqual([
      '2028-02-29',
    ]);
  });

  it('omits nonexistent days with the skip policy, still consuming their index', () => {
    const target = rule('2027-01-31', {
      missingDayPolicy: 'skip',
      occurrenceCount: 3,
    });
    expect(
      scheduleOf(target, {
        from: d('2027-01-01'),
        toExclusive: d('2028-01-01'),
      }).map((item) => [item.date.toString(), item.index]),
    ).toEqual([
      ['2027-01-31', 0],
      ['2027-03-31', 2],
    ]);
  });

  it('turns 29 February into 28 February in common years or skips it', () => {
    const clamp = rule('2028-02-29', { frequency: 'yearly' });
    expect(dates(clamp, '2028-01-01', '2033-01-01')).toEqual([
      '2028-02-29',
      '2029-02-28',
      '2030-02-28',
      '2031-02-28',
      '2032-02-29',
    ]);
    const skip = rule('2028-02-29', {
      frequency: 'yearly',
      missingDayPolicy: 'skip',
    });
    expect(dates(skip, '2028-01-01', '2033-01-01')).toEqual([
      '2028-02-29',
      '2032-02-29',
    ]);
  });

  it('crosses the year change from the anchor', () => {
    expect(dates(rule('2026-11-15'), '2026-12-01', '2027-03-01')).toEqual([
      '2026-12-15',
      '2027-01-15',
      '2027-02-15',
    ]);
    expect(
      dates(
        rule('2026-12-28', { frequency: 'weekly' }),
        '2026-12-28',
        '2027-01-12',
      ),
    ).toEqual(['2026-12-28', '2027-01-04', '2027-01-11']);
  });

  it('keeps consecutive civil dates across DST changes in any zone', () => {
    for (const zone of [
      'America/New_York',
      'Europe/Berlin',
      'America/Sao_Paulo',
    ]) {
      const daily = rule('2027-03-06', { frequency: 'daily' }, zone);
      expect(dates(daily, '2027-03-06', '2027-03-16')).toHaveLength(10);
      const fall = rule('2027-10-30', { frequency: 'daily' }, zone);
      expect(dates(fall, '2027-10-30', '2027-11-09')).toEqual([
        '2027-10-30',
        '2027-10-31',
        '2027-11-01',
        '2027-11-02',
        '2027-11-03',
        '2027-11-04',
        '2027-11-05',
        '2027-11-06',
        '2027-11-07',
        '2027-11-08',
      ]);
    }
  });

  it('treats start, end date and count as inclusive', () => {
    const ended = rule('2027-01-10', { endOn: d('2027-04-10') });
    expect(dates(ended, '2026-01-01', '2028-01-01')).toEqual([
      '2027-01-10',
      '2027-02-10',
      '2027-03-10',
      '2027-04-10',
    ]);
    const counted = rule('2027-01-10', { occurrenceCount: 3 });
    expect(dates(counted, '2026-01-01', '2030-01-01')).toEqual([
      '2027-01-10',
      '2027-02-10',
      '2027-03-10',
    ]);
    expect(dates(counted, '2027-02-11', '2030-01-01')).toEqual(['2027-03-10']);
    expect(isOccurrence(counted, d('2027-01-10'))).toBe(true);
    expect(isOccurrence(counted, d('2027-04-10'))).toBe(false);
    expect(isOccurrence(counted, d('2027-01-09'))).toBe(false);
  });

  it('projects at most three occurrences when three are configured', () => {
    for (const frequency of [
      'daily',
      'weekly',
      'biweekly',
      'monthly',
      'yearly',
    ] as const) {
      const target = rule('2027-01-31', { frequency, occurrenceCount: 3 });
      expect(dates(target, '2027-01-01', '2035-01-01')).toHaveLength(3);
    }
  });

  it('supports weekly, biweekly and custom steps from the start weekday', () => {
    expect(
      dates(
        rule('2027-01-06', { frequency: 'biweekly' }),
        '2027-01-01',
        '2027-02-15',
      ),
    ).toEqual(['2027-01-06', '2027-01-20', '2027-02-03']);
    const quarterly = rule('2027-01-31', {
      customUnit: 'month',
      frequency: 'custom',
      intervalCount: 3,
    });
    expect(dates(quarterly, '2027-01-01', '2028-01-01')).toEqual([
      '2027-01-31',
      '2027-04-30',
      '2027-07-31',
      '2027-10-31',
    ]);
    const everyTwoWeeks = rule('2027-01-04', {
      customUnit: 'week',
      frequency: 'custom',
      intervalCount: 2,
    });
    expect(dates(everyTwoWeeks, '2027-01-10', '2027-02-10')).toEqual([
      '2027-01-18',
      '2027-02-01',
    ]);
    const everyTenDays = rule('2027-01-01', {
      customUnit: 'day',
      frequency: 'custom',
      intervalCount: 10,
    });
    expect(dates(everyTenDays, '2027-01-01', '2027-02-01')).toEqual([
      '2027-01-01',
      '2027-01-11',
      '2027-01-21',
      '2027-01-31',
    ]);
    const biennial = rule('2028-02-29', {
      customUnit: 'year',
      frequency: 'custom',
      intervalCount: 2,
    });
    expect(dates(biennial, '2028-01-01', '2033-01-01')).toEqual([
      '2028-02-29',
      '2030-02-28',
      '2032-02-29',
    ]);
  });

  it('hides paused dates without moving the end of a counted series', () => {
    const target = rule('2027-01-10', { occurrenceCount: 6 });
    target.pause(d('2027-02-01'), later);
    target.resume(d('2027-04-01'), later);
    expect(dates(target, '2027-01-01', '2028-01-01')).toEqual([
      '2027-01-10',
      '2027-04-10',
      '2027-05-10',
      '2027-06-10',
    ]);
  });

  it('shows no new occurrence while a pause has no end', () => {
    const target = rule('2027-01-10');
    target.pause(d('2027-03-01'), later);
    expect(dates(target, '2027-03-01', '2028-03-01')).toEqual([]);
  });

  it('applies a revision only from its effective date, keeping the anchor', () => {
    const target = rule('2027-01-31');
    target.revise(
      d('2027-03-15'),
      { ...target.latestTerms(), amount: Money.fromDecimal('1700.00', brl) },
      later,
    );
    const occurrences = scheduleOf(target, {
      from: d('2027-01-01'),
      toExclusive: d('2027-06-01'),
    });
    expect(
      occurrences.map((item) => [item.date.toString(), item.ruleVersion]),
    ).toEqual([
      ['2027-01-31', 1],
      ['2027-02-28', 1],
      ['2027-03-31', 2],
      ['2027-04-30', 2],
      ['2027-05-31', 2],
    ]);
  });

  it('lets a same-day revision supersede the previous version', () => {
    const target = rule('2027-01-10');
    target.revise(
      d('2027-01-10'),
      { ...target.latestTerms(), occurrenceCount: 1 },
      later,
    );
    expect(dates(target, '2027-01-01', '2028-01-01')).toEqual(['2027-01-10']);
    expect(target.versionOn(d('2027-01-10'))?.number).toBe(2);
  });

  it('stops after the end date of an ended rule and projects nothing in the trash', () => {
    const target = rule('2027-01-10');
    target.end(d('2027-03-10'), later);
    expect(dates(target, '2027-01-01', '2028-01-01')).toEqual([
      '2027-01-10',
      '2027-02-10',
      '2027-03-10',
    ]);
    target.trash(later);
    expect(dates(target, '2027-01-01', '2028-01-01')).toEqual([]);
    target.restoreFromTrash(later);
    expect(target.lifecycle).toBe('ended');
    expect(dates(target, '2027-01-01', '2028-01-01')).toHaveLength(3);
  });

  it('returns the next occurrences within twelve months', () => {
    expect(
      nextOccurrencesOf(rule('2027-01-31'), d('2027-02-01'), 3).map(String),
    ).toEqual(['2027-02-28', '2027-03-31', '2027-04-30']);
    expect(
      nextOccurrencesOf(
        rule('2027-01-31', { frequency: 'yearly' }),
        d('2027-02-01'),
        3,
      ).map(String),
    ).toEqual(['2028-01-31']);
    expect(
      nextOccurrencesOf(
        rule('2027-02-01', { frequency: 'yearly', occurrenceCount: 1 }),
        d('2027-02-02'),
        3,
      ),
    ).toEqual([]);
  });

  it('computes far windows directly from the anchor', () => {
    const target = rule('2026-01-01', { frequency: 'daily' });
    expect(dates(target, '2099-12-30', '2100-01-02')).toEqual([
      '2099-12-30',
      '2099-12-31',
      '2100-01-01',
    ]);
    expect(dates(target, '2027-01-01', '2026-12-01')).toEqual([]);
  });

  it('refuses a revision that changes the schedule shape (weekly to monthly)', () => {
    const target = rule('2027-01-06', {
      frequency: 'weekly',
      occurrenceCount: 5,
    });
    for (const change of [
      { frequency: 'monthly' },
      { customUnit: 'week', frequency: 'custom', intervalCount: 2 },
      { missingDayPolicy: 'skip' },
    ] as const) {
      expect(() => {
        target.revise(
          d('2027-01-20'),
          { ...target.latestTerms(), ...change },
          later,
        );
      }).toThrow(InvalidRecurrenceRuleError);
    }
    expect(dates(target, '2027-01-01', '2028-01-01')).toHaveLength(5);
    expect(target.currentVersion).toBe(1);
  });

  it('never projects more than the latest count across pauses and revisions', () => {
    let seed = 20_261_130;
    const random = (limit: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % limit;
    };
    const frequencies = [
      'daily',
      'weekly',
      'biweekly',
      'monthly',
      'yearly',
    ] as const;
    for (let trial = 0; trial < 200; trial += 1) {
      const frequency = frequencies[random(frequencies.length)] ?? 'monthly';
      const target = rule('2027-01-31', {
        frequency,
        missingDayPolicy: random(2) === 0 ? 'skip' : 'last-valid-day',
        occurrenceCount: 1 + random(12),
      });
      let from = d('2027-01-31');
      for (let step = 0; step < 6; step += 1) {
        from = from.addDays(1 + random(60));
        const latest = target.latestTerms();
        switch (random(3)) {
          case 0:
            if (target.latest.status === 'paused') target.resume(from, later);
            else target.pause(from, later);
            break;
          case 1:
            target.revise(
              from,
              {
                ...latest,
                amount: Money.fromDecimal(String(100 + random(900)), brl),
              },
              later,
            );
            break;
          default:
            target.revise(
              from,
              {
                ...latest,
                occurrenceCount: (latest.occurrenceCount ?? 1) + random(4),
              },
              later,
            );
        }
      }
      const total = dates(target, '2027-01-01', '2040-01-01').length;
      expect(total).toBeLessThanOrEqual(target.latest.occurrenceCount ?? 0);
    }
  });
});

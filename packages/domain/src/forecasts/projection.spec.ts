import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import { forecastHorizon } from './forecast-horizon.js';
import {
  decodeOccurrenceId,
  eventResolutionKey,
  recurrenceResolutionKey,
  resolutionKeyOfOccurrenceId,
} from './occurrence-id.js';
import {
  forecastTotals,
  ForecastWindowTooLargeError,
  MAX_PROJECTED_OCCURRENCES,
  occurrenceDueInstant,
  orderProjectedOccurrences,
  originalScheduledOn,
  projectOccurrences,
  rescheduledProjected,
  resolutionKeyOf,
  resolveCurrentOccurrence,
  resolveOccurrence,
  type ProjectedOccurrence,
} from './projection.js';
import { RecurrenceRule, type RecurrenceTerms } from './recurrence-rule.js';

const brl = Currency.create('BRL', 2);
const usd = Currency.create('USD', 2);
const created = new Date('2026-11-30T12:00:00.000Z');
const d = (value: string): CivilDate => CivilDate.parse(value);
const today = d('2026-11-30');
const horizon = forecastHorizon(today);

const terms: RecurrenceTerms = {
  accountId: 'account-id',
  amount: Money.fromDecimal('50.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  customUnit: null,
  description: 'Academia',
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
  id: string,
  startOn: string,
  changes: Partial<RecurrenceTerms> = {},
  timeZone = 'America/Sao_Paulo',
): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: created,
    id,
    ownerId: 'owner-id',
    startOn: d(startOn),
    terms: { ...terms, ...changes },
    timeZone,
  });
}

const datesOf = (items: readonly ProjectedOccurrence[]): string[] =>
  items.map((item) => item.scheduledOn.toString());

describe('projection of occurrences (US-060, ADR-045)', () => {
  it('projects a 50,00 BRL monthly rule with a stable id per date', () => {
    const items = projectOccurrences(
      {
        recurrences: [
          rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-12-05'),
        ],
      },
      horizon,
    );
    expect(items).toHaveLength(12);
    expect(items[0]).toMatchObject({
      accountId: 'account-id',
      description: 'Academia',
      id: 'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.2026-12-05',
      kind: 'expense',
      mandatory: true,
      ruleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ruleVersion: 1,
      source: 'recurrence',
      timeZone: 'America/Sao_Paulo',
    });
    expect(items[0]?.amount.toDecimal()).toBe('50.00');
    expect(datesOf(items).at(-1)).toBe('2027-11-05');
    for (const item of items) {
      expect(decodeOccurrenceId(item.id)).toMatchObject({
        ruleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        source: 'recurrence',
      });
    }
  });

  it('keeps only occurrences within 12 months for a longer rule', () => {
    const items = projectOccurrences(
      {
        recurrences: [
          rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-11-30', {
            endOn: d('2030-12-31'),
          }),
        ],
      },
      horizon,
    );
    expect(datesOf(items)[0]).toBe('2026-11-30');
    expect(datesOf(items).at(-1)).toBe('2027-10-30');
    expect(items).toHaveLength(12);
  });

  it('includes today and excludes the exclusive horizon end', () => {
    const items = projectOccurrences(
      {
        recurrences: [
          rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-11-30', {
            frequency: 'yearly',
          }),
        ],
      },
      horizon,
    );
    expect(datesOf(items)).toEqual(['2026-11-30']);
  });

  it('handles today on 29/02: the horizon ends on 28/02 of next year', () => {
    const leap = forecastHorizon(d('2028-02-29'));
    const daily = projectOccurrences(
      {
        recurrences: [
          rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2028-02-29', {
            frequency: 'daily',
          }),
        ],
      },
      leap,
    );
    expect(datesOf(daily)[0]).toBe('2028-02-29');
    expect(datesOf(daily).at(-1)).toBe('2029-02-27');
    expect(daily).toHaveLength(365);
  });

  it('computes civil dates regardless of DST in the rule zone', () => {
    const newYork = projectOccurrences(
      {
        recurrences: [
          rule(
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            '2027-03-13',
            { frequency: 'daily' },
            'America/New_York',
          ),
        ],
      },
      { from: d('2027-03-13'), toExclusive: d('2027-03-16') },
    );
    expect(datesOf(newYork)).toEqual([
      '2027-03-13',
      '2027-03-14',
      '2027-03-15',
    ]);
    const london = projectOccurrences(
      {
        recurrences: [
          rule(
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            '2027-10-30',
            { frequency: 'daily' },
            'Europe/London',
          ),
        ],
      },
      { from: d('2027-10-30'), toExclusive: d('2027-11-01') },
    );
    expect(datesOf(london)).toEqual(['2027-10-30', '2027-10-31']);
    expect(london[0]?.timeZone).toBe('Europe/London');
  });

  it('excludes paused dates and uses the version that owns each date', () => {
    const target = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-12-05');
    target.revise(
      d('2027-02-01'),
      { ...terms, amount: Money.fromDecimal('60.00', brl) },
      created,
    );
    target.pause(d('2027-04-01'), created);
    target.resume(d('2027-06-01'), created);
    const items = projectOccurrences({ recurrences: [target] }, horizon);
    expect(datesOf(items)).not.toContain('2027-04-05');
    expect(datesOf(items)).not.toContain('2027-05-05');
    expect(items.map((item) => item.id).slice(0, 4)).toEqual([
      'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.2026-12-05',
      'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.2027-01-05',
      'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.2.2027-02-05',
      'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.2.2027-03-05',
    ]);
    expect(items[2]?.amount.toDecimal()).toBe('60.00');
    expect(
      items.find((i) => i.scheduledOn.toString() === '2027-06-05')?.ruleVersion,
    ).toBe(4);
  });

  it('projects nothing for a trashed rule and nothing after an ended rule end', () => {
    const trashed = rule('11111111-1111-4111-8111-111111111111', '2026-12-05');
    trashed.trash(created);
    const ended = rule('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '2026-11-30', {
      frequency: 'weekly',
    });
    ended.end(d('2026-12-07'), created);
    const items = projectOccurrences(
      { recurrences: [trashed, ended] },
      horizon,
    );
    expect(datesOf(items)).toEqual(['2026-11-30', '2026-12-07']);
  });

  it('orders by date then id and is deterministic', () => {
    const sources = {
      recurrences: [
        rule('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '2026-12-10'),
        rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-12-10', {
          kind: 'income',
        }),
        rule('cccccccc-cccc-4ccc-8ccc-cccccccccccc', '2026-12-01', {
          frequency: 'weekly',
        }),
      ],
    };
    const first = projectOccurrences(sources, horizon);
    const second = projectOccurrences(sources, horizon);
    expect(second).toEqual(first);
    const tenth = first.filter(
      (i) => i.scheduledOn.toString() === '2026-12-10',
    );
    expect(tenth.map((i) => i.ruleId)).toEqual([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ]);
    for (let index = 1; index < first.length; index += 1) {
      const previous = first[index - 1];
      const current = first[index];
      if (previous === undefined || current === undefined) continue;
      expect(
        previous.scheduledOn.compare(current.scheduledOn),
      ).toBeLessThanOrEqual(0);
    }
    expect(new Set(first.map((i) => i.id)).size).toBe(first.length);
  });

  it('drops resolved and repeated ids', () => {
    const sources = {
      recurrences: [rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-12-05')],
    };
    const all = projectOccurrences(sources, horizon);
    const filtered = projectOccurrences(
      sources,
      horizon,
      new Set([
        resolutionKeyOfOccurrenceId(
          'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.2026-12-05',
        ),
      ]),
    );
    expect(filtered).toHaveLength(all.length - 1);
    expect(orderProjectedOccurrences([...all, ...all])).toEqual(all);
  });

  it('keeps a date resolved under v1 out after a revise, pause or resume moves it to a later version (INV-021)', () => {
    const ruleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const target = rule(ruleId, '2026-11-30');
    const resolved = new Set([
      resolutionKeyOfOccurrenceId(`r.${ruleId}.1.2026-11-30`),
    ]);
    // Revise from today: 30/11 now belongs to v2.
    target.revise(
      today,
      { ...terms, amount: Money.fromDecimal('55.00', brl) },
      created,
    );
    const moved = projectOccurrences({ recurrences: [target] }, horizon);
    expect(moved.map((item) => item.id)).toContain(`r.${ruleId}.2.2026-11-30`);
    const afterRevise = projectOccurrences(
      { recurrences: [target] },
      horizon,
      resolved,
    );
    expect(datesOf(afterRevise)).not.toContain('2026-11-30');
    expect(datesOf(afterRevise)).toContain('2026-12-30');
    // Pause and resume from today: 30/11 now belongs to v4.
    target.pause(today, created);
    target.resume(today, created);
    expect(
      projectOccurrences({ recurrences: [target] }, horizon).find(
        (item) => item.scheduledOn.toString() === '2026-11-30',
      )?.ruleVersion,
    ).toBe(4);
    expect(
      datesOf(projectOccurrences({ recurrences: [target] }, horizon, resolved)),
    ).not.toContain('2026-11-30');
    expect(
      orderProjectedOccurrences(
        projectOccurrences({ recurrences: [target] }, horizon),
        resolved,
      ).map((item) => item.scheduledOn.toString()),
    ).not.toContain('2026-11-30');
  });

  it('keys a resolution by rule + date or by event, never by version', () => {
    const ruleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const key = recurrenceResolutionKey(ruleId, d('2026-12-05'));
    expect(resolutionKeyOfOccurrenceId(`r.${ruleId}.1.2026-12-05`)).toBe(key);
    expect(resolutionKeyOfOccurrenceId(`r.${ruleId}.7.2026-12-05`)).toBe(key);
    expect(resolutionKeyOfOccurrenceId(`r.${ruleId}.1.2026-12-06`)).not.toBe(
      key,
    );
    expect(resolutionKeyOfOccurrenceId(`e.${ruleId}`)).toBe(
      eventResolutionKey(ruleId),
    );
    expect(eventResolutionKey(ruleId)).not.toBe(key);
    const [first] = projectOccurrences(
      { recurrences: [rule(ruleId, '2026-12-05')] },
      horizon,
    );
    expect(first === undefined ? '' : resolutionKeyOf(first)).toBe(key);
  });

  it('totals income and expense per currency, never across currencies', () => {
    const items = projectOccurrences(
      {
        recurrences: [
          rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '2026-12-05', {
            occurrenceCount: 2,
          }),
          rule('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '2026-12-06', {
            amount: Money.fromDecimal('1000.10', brl),
            kind: 'income',
            occurrenceCount: 1,
          }),
          rule('cccccccc-cccc-4ccc-8ccc-cccccccccccc', '2026-12-07', {
            amount: Money.fromDecimal('9.99', usd),
            accountId: null,
            occurrenceCount: 3,
          }),
        ],
      },
      horizon,
    );
    const totals = forecastTotals(items).map((total) => ({
      code: total.currency.code,
      expense: total.expense.toDecimal(),
      income: total.income.toDecimal(),
    }));
    expect(totals).toEqual([
      { code: 'BRL', expense: '100.00', income: '1000.10' },
      { code: 'USD', expense: '29.97', income: '0.00' },
    ]);
    expect(forecastTotals([])).toEqual([]);
  });

  it('refuses a window with more occurrences than the limit instead of truncating', () => {
    const daily = (id: string): RecurrenceRule =>
      rule(id, '2026-11-30', { frequency: 'daily' });
    const ids = Array.from(
      { length: 14 },
      (_, index) =>
        `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
    );
    // 14 daily rules × 365 days = 5110 > 5000.
    expect(() =>
      projectOccurrences({ recurrences: ids.map(daily) }, horizon),
    ).toThrow(new ForecastWindowTooLargeError(MAX_PROJECTED_OCCURRENCES));
    // 13 × 365 = 4745 is accepted with exact totals.
    const accepted = projectOccurrences(
      { recurrences: ids.slice(0, 13).map(daily) },
      horizon,
    );
    expect(accepted).toHaveLength(4745);
    expect(forecastTotals(accepted)[0]?.expense.toDecimal()).toBe('237250.00');
    // Resolved occurrences do not count towards the limit.
    expect(() =>
      projectOccurrences(
        { recurrences: [daily(ids[0] ?? '')] },
        horizon,
        new Set([
          resolutionKeyOfOccurrenceId(`r.${ids[0] ?? ''}.1.2026-11-30`),
        ]),
        364,
      ),
    ).not.toThrow();
  });
});

describe('resolveOccurrence (ADR-045, for US-062)', () => {
  const ruleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  function revised(): RecurrenceRule {
    const target = rule(ruleId, '2026-12-05');
    target.revise(
      d('2027-02-01'),
      { ...terms, amount: Money.fromDecimal('60.00', brl) },
      created,
    );
    target.pause(d('2027-04-01'), created);
    return target;
  }

  it('returns the occurrence when the date is real and the version owns it', () => {
    const target = revised();
    const first = resolveOccurrence(
      target,
      decodeOccurrenceId(`r.${ruleId}.1.2027-01-05`),
    );
    expect(first?.id).toBe(`r.${ruleId}.1.2027-01-05`);
    expect(first?.amount.toDecimal()).toBe('50.00');
    const second = resolveOccurrence(
      target,
      decodeOccurrenceId(`r.${ruleId}.2.2027-03-05`),
    );
    expect(second?.amount.toDecimal()).toBe('60.00');
  });

  it('refuses a version that does not own the date', () => {
    const target = revised();
    expect(
      resolveOccurrence(target, decodeOccurrenceId(`r.${ruleId}.1.2027-03-05`)),
    ).toBeNull();
    expect(
      resolveOccurrence(target, decodeOccurrenceId(`r.${ruleId}.2.2027-01-05`)),
    ).toBeNull();
    expect(
      resolveOccurrence(target, decodeOccurrenceId(`r.${ruleId}.9.2027-01-05`)),
    ).toBeNull();
  });

  it('refuses dates outside the series, paused dates and other rules', () => {
    const target = revised();
    for (const id of [
      `r.${ruleId}.1.2027-01-06`,
      `r.${ruleId}.1.2026-11-05`,
      `r.${ruleId}.3.2027-04-05`,
      `r.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.1.2027-01-05`,
      `e.${ruleId}`,
    ]) {
      expect(resolveOccurrence(target, decodeOccurrenceId(id)), id).toBeNull();
    }
    const trashed = rule(ruleId, '2026-12-05');
    trashed.trash(created);
    expect(
      resolveOccurrence(
        trashed,
        decodeOccurrenceId(`r.${ruleId}.1.2026-12-05`),
      ),
    ).toBeNull();
  });

  it('resolves a date under the version that owns it now, whatever the id version', () => {
    const target = revised();
    expect(resolveCurrentOccurrence(target, ruleId, d('2027-03-05'))?.id).toBe(
      `r.${ruleId}.2.2027-03-05`,
    );
    expect(resolveCurrentOccurrence(target, ruleId, d('2027-01-05'))?.id).toBe(
      `r.${ruleId}.1.2027-01-05`,
    );
    expect(
      resolveCurrentOccurrence(target, ruleId, d('2027-04-05')),
    ).toBeNull();
    expect(
      resolveCurrentOccurrence(target, ruleId, d('2027-01-06')),
    ).toBeNull();
    expect(
      resolveCurrentOccurrence(
        target,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        d('2027-01-05'),
      ),
    ).toBeNull();
  });

  it('resolves past occurrences too, outside the horizon', () => {
    const target = rule(ruleId, '2020-01-31');
    expect(
      resolveOccurrence(
        target,
        decodeOccurrenceId(`r.${ruleId}.1.2020-02-29`),
      )?.scheduledOn.toString(),
    ).toBe('2020-02-29');
  });
});

describe('rescheduled occurrences and due instants (US-063)', () => {
  const ruleId = '7d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';

  it('keeps the original identity and key on the new date', () => {
    const [first] = projectOccurrences(
      { recurrences: [rule(ruleId, '2026-12-10')] },
      horizon,
    );
    if (first === undefined) throw new Error('missing occurrence');
    const moved = rescheduledProjected(first, d('2027-01-20'));
    expect(moved.id).toBe(first.id);
    expect(moved.scheduledOn.toString()).toBe('2027-01-20');
    expect(originalScheduledOn(moved).toString()).toBe('2026-12-10');
    expect(resolutionKeyOf(moved)).toBe(resolutionKeyOf(first));
  });

  it('falls due at the start of the next local day, DST included', () => {
    const [saoPaulo] = projectOccurrences(
      { recurrences: [rule(ruleId, '2026-12-10')] },
      horizon,
    );
    if (saoPaulo === undefined) throw new Error('missing occurrence');
    expect(occurrenceDueInstant(saoPaulo).toISOString()).toBe(
      '2026-12-11T03:00:00.000Z',
    );
    const [newYork] = projectOccurrences(
      {
        recurrences: [rule(ruleId, '2027-03-13', {}, 'America/New_York')],
      },
      { from: d('2027-03-13'), toExclusive: d('2027-03-14') },
    );
    if (newYork === undefined) throw new Error('missing occurrence');
    expect(occurrenceDueInstant(newYork).toISOString()).toBe(
      '2027-03-14T05:00:00.000Z',
    );
  });
});

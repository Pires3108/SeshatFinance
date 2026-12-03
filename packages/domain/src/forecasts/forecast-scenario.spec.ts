import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  copyScenarioHypotheses,
  projectScenario,
  reviseScenarioHypothesis,
} from './forecast-scenario.js';
import { forecastHorizon } from './forecast-horizon.js';
import { type ProjectedOccurrence } from './projection.js';

const window = forecastHorizon(CivilDate.parse('2027-01-30'));
const occurrence: ProjectedOccurrence = {
  accountId: null,
  amount: Money.fromDecimal('100.25', Currency.create('BRL', 2)),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  description: 'Projected rent',
  dueAt: new Date('2027-01-31T10:00:00Z'),
  eventId: 'a',
  id: 'e.a',
  kind: 'expense',
  mandatory: true,
  ruleId: null,
  ruleVersion: null,
  scheduledOn: CivilDate.parse('2027-01-31'),
  source: 'event',
  subcategoryId: null,
  timeZone: 'UTC',
};

describe('forecast scenario', () => {
  it('keeps projected copies independent and retains precision and currency', () => {
    const [a] = copyScenarioHypotheses([occurrence]);
    const [b] = copyScenarioHypotheses([occurrence]);
    if (a === undefined || b === undefined)
      throw new Error('Missing hypothesis.');
    const revised = reviseScenarioHypothesis(
      a,
      { amount: '9007199254740993.01' },
      window,
    );
    const usd = {
      ...b,
      id: 'e.b',
      amount: Money.fromDecimal(
        '20.00',
        Currency.create('USD', 2),
      ).toSnapshot(),
    };
    expect(
      projectScenario([revised, usd], window).totals.map(({ expense }) =>
        expense.toSnapshot(),
      ),
    ).toEqual([revised.amount, usd.amount]);
    expect(b.amount.amount).toBe('100.25');
    expect(occurrence.amount.toDecimal()).toBe('100.25');
    expect(() =>
      reviseScenarioHypothesis(a, { amount: '1.001' }, window),
    ).toThrow();
    expect(() =>
      reviseScenarioHypothesis(a, { amount: '0.00' }, window),
    ).toThrow();
  });

  it('repeats from the anchor with a clamped month end and an exclusive horizon', () => {
    const [item] = copyScenarioHypotheses([occurrence]);
    if (item === undefined) throw new Error('Missing hypothesis.');
    const monthly = reviseScenarioHypothesis(
      item,
      { recurrence: 'monthly' },
      window,
    );
    const projected = projectScenario([monthly], window).occurrences;
    expect(projected.slice(0, 3).map(({ scheduledOn }) => scheduledOn)).toEqual(
      ['2027-01-31', '2027-02-28', '2027-03-31'],
    );
    expect(projected.at(-1)?.scheduledOn).toBe('2027-12-31');
    expect(projected[0]?.dueAt).toBe('2027-01-31T10:00:00.000Z');
    expect(projected[1]?.dueAt).toBeNull();
    expect(() =>
      reviseScenarioHypothesis(
        item,
        { scheduledOn: window.toExclusive.toString() },
        window,
      ),
    ).toThrow();
    const hidden = reviseScenarioHypothesis(
      monthly,
      { present: false },
      window,
    );
    expect(projectScenario([hidden], window).occurrences).toEqual([]);
    const moved = reviseScenarioHypothesis(
      hidden,
      { scheduledOn: '2027-02-03', present: true },
      window,
    );
    expect(projectScenario([moved], window).occurrences[0]).toMatchObject({
      scheduledOn: '2027-02-03',
      dueAt: null,
    });
  });
});

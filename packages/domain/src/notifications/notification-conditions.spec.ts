import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import type { ProjectedOccurrence } from '../forecasts/projection.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  goalDeadlineCondition,
  invoiceNotificationTriggers,
  isWithinNotificationLead,
  negativeBalanceCondition,
  obligationNotificationTrigger,
} from './notification-conditions.js';

const d = (value: string): CivilDate => CivilDate.parse(value);
const brl = Currency.create('BRL', 2);

describe('isWithinNotificationLead', () => {
  it.each([
    ['2026-12-27', false],
    ['2026-12-28', true],
    ['2026-12-31', true],
    ['2027-01-01', false],
  ])('on %s, for 2026-12-31: %s', (today, expected) => {
    expect(isWithinNotificationLead(d('2026-12-31'), d(today))).toBe(expected);
  });
});

describe('negativeBalanceCondition', () => {
  it.each([
    ['active', -1n, 'holds'],
    ['active', 0n, 'ended'],
    ['active', 1n, 'ended'],
    ['archived', -1n, 'unknown'],
    ['archived', 0n, 'ended'],
    ['trashed', -1n, 'unknown'],
    ['trashed', 0n, 'unknown'],
  ] as const)('%s account at %s is %s', (lifecycle, minor, expected) => {
    expect(
      negativeBalanceCondition({
        balance: Money.fromMinorUnits(minor, brl),
        lifecycle,
      }),
    ).toBe(expected);
  });
});

describe('invoiceNotificationTriggers', () => {
  const triggers = (
    today: string,
    state: 'attention' | 'on-time' | 'paid' | 'no-purchases' = 'attention',
    status: 'open' | 'closed' = 'open',
  ): readonly string[] =>
    invoiceNotificationTriggers({
      closesOn: d('2026-12-10'),
      due: {
        daysUntilDue: Math.round(
          d('2026-12-12').compare(d(today)) / 86_400_000,
        ),
        state,
      },
      status,
      today: d(today),
    });

  it.each([
    ['2026-12-06', []],
    ['2026-12-07', ['invoice_closing_soon']],
    ['2026-12-09', ['invoice_closing_soon', 'invoice_due_soon']],
    ['2026-12-10', ['invoice_closing_soon', 'invoice_due_soon']],
    ['2026-12-11', ['invoice_due_soon']],
    ['2026-12-12', ['invoice_due_soon']],
    ['2026-12-13', []],
  ])('on %s: %j', (today, expected) => {
    expect(triggers(today)).toEqual(expected);
  });

  it('ignores the attention days of the card', () => {
    expect(triggers('2026-12-09', 'on-time', 'closed')).toEqual([
      'invoice_due_soon',
    ]);
  });

  it('says nothing about closing a closed invoice or paying nothing', () => {
    expect(triggers('2026-12-09', 'paid', 'closed')).toEqual([]);
    expect(triggers('2026-12-09', 'no-purchases')).toEqual([
      'invoice_closing_soon',
    ]);
  });
});

describe('obligationNotificationTrigger', () => {
  const longAgo = new Date('2020-01-01T00:00:00.000Z');

  function trigger(
    now: string,
    changes: Partial<ProjectedOccurrence> = {},
    registeredAt = longAgo,
  ): string | null {
    return obligationNotificationTrigger({
      now: new Date(now),
      occurrence: {
        accountId: null,
        amount: Money.fromMinorUnits(100n, brl),
        categoryId: null,
        costCenterId: null,
        counterpartyId: null,
        counterpartyName: null,
        description: 'Synthetic',
        dueAt: null,
        eventId: null,
        id: 'synthetic',
        kind: 'expense',
        mandatory: true,
        ruleId: null,
        ruleVersion: null,
        // Clocks in New York go forward on this day: EST before, EDT after.
        scheduledOn: d('2027-03-14'),
        source: 'recurrence',
        subcategoryId: null,
        timeZone: 'America/New_York',
        ...changes,
      },
      registeredAt,
    });
  }

  it.each([
    // The third day before starts at midnight in New York (UTC-5).
    ['2027-03-11T04:59:59.999Z', null],
    ['2027-03-11T05:00:00.000Z', 'obligation_due_soon'],
    // The day itself is not late yet; it ends at midnight, now UTC-4.
    ['2027-03-15T03:59:59.999Z', 'obligation_due_soon'],
    ['2027-03-15T04:00:00.000Z', 'obligation_overdue'],
  ])('at %s across a clock change: %s', (now, expected) => {
    expect(trigger(now)).toBe(expected);
  });

  it('is overdue from the exact instant of an event that has one', () => {
    const changes = {
      dueAt: new Date('2027-03-14T15:00:00.000Z'),
      source: 'event',
    } as const;
    expect(trigger('2027-03-14T14:59:59.999Z', changes)).toBe(
      'obligation_due_soon',
    );
    expect(trigger('2027-03-14T15:00:00.000Z', changes)).toBe(
      'obligation_overdue',
    );
  });

  it('never notifies an optional item', () => {
    for (const now of ['2027-03-14T12:00:00.000Z', '2027-03-16T12:00:00.000Z'])
      expect(trigger(now, { mandatory: false })).toBeNull();
  });

  it('is silent only when already due before its registration', () => {
    const now = '2027-03-20T00:00:00.000Z';
    const due = new Date('2027-03-15T04:00:00.000Z');
    expect(trigger(now, {}, due)).toBe('obligation_overdue');
    expect(trigger(now, {}, new Date(due.getTime() + 1))).toBeNull();
  });
});

describe('goalDeadlineCondition', () => {
  const today = d('2026-12-24');
  it.each([
    ['2026-12-23', 'in-progress', 'ended'],
    ['2026-12-24', 'in-progress', 'holds'],
    ['2026-12-27', 'in-progress', 'holds'],
    ['2026-12-28', 'in-progress', 'ended'],
    ['2026-12-27', 'completed', 'ended'],
    ['2026-12-27', 'paused', 'ended'],
    ['2026-12-27', 'archived', 'ended'],
    ['2026-12-27', 'indeterminate', 'unknown'],
    ['2026-12-28', 'indeterminate', 'ended'],
  ] as const)('deadline %s, %s: %s', (deadline, status, expected) => {
    expect(
      goalDeadlineCondition({ deadline: d(deadline), status, today }),
    ).toBe(expected);
  });

  it('has nothing to notify without a deadline', () => {
    expect(
      goalDeadlineCondition({ deadline: null, status: 'in-progress', today }),
    ).toBe('ended');
  });
});

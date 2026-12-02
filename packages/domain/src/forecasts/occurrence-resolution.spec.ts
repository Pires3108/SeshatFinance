import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
} from './occurrence-id.js';
import {
  assertRealizationDate,
  assertRescheduleDate,
  ForecastOccurrenceResolution,
  FutureRealizationDateError,
  InvalidOccurrenceResolutionError,
  InvalidRescheduleDateError,
  OccurrenceResolutionUndoneError,
} from './occurrence-resolution.js';
import { resolutionKeyOf, type ProjectedOccurrence } from './projection.js';

const ownerId = '00000000-0000-4000-8000-000000000001';
const ruleId = '00000000-0000-4000-8000-000000000002';
const eventId = '00000000-0000-4000-8000-000000000003';
const transactionId = '00000000-0000-4000-8000-000000000004';
const at = new Date('2026-12-01T12:00:00.000Z');
const brl = Currency.create('BRL', 2);

function occurrence(
  overrides: Partial<ProjectedOccurrence> = {},
): ProjectedOccurrence {
  const scheduledOn = CivilDate.parse('2026-12-05');
  return {
    accountId: null,
    amount: Money.fromDecimal('1500.25', brl),
    categoryId: null,
    costCenterId: null,
    counterpartyId: null,
    counterpartyName: 'Empresa',
    description: 'Salário',
    dueAt: null,
    eventId: null,
    id: encodeRecurrenceOccurrenceId(ruleId, 2, scheduledOn),
    kind: 'income',
    mandatory: true,
    ruleId,
    ruleVersion: 2,
    scheduledOn,
    source: 'recurrence',
    subcategoryId: null,
    timeZone: 'America/Sao_Paulo',
    ...overrides,
  };
}

describe('ForecastOccurrenceResolution', () => {
  it('confirms a recurrence occurrence with its source columns and a projected copy', () => {
    const resolution = ForecastOccurrenceResolution.confirm({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000005',
      occurrence: occurrence(),
      ownerId,
      transactionId,
    });
    const value = resolution.toSnapshot();
    expect(value).toMatchObject({
      forecastEventId: null,
      ruleId,
      ruleVersion: 2,
      scheduledOn: '2026-12-05',
      source: 'recurrence',
      state: 'confirmed',
      transactionId,
      undoneAt: null,
      version: 1,
    });
    expect(value.projected.amount.amount).toBe('1500.25');
    expect(resolution.isActive).toBe(true);
    const restored = resolution.projectedOccurrence();
    expect(restored.id).toBe(occurrence().id);
    expect(restored.amount.equals(occurrence().amount)).toBe(true);
    expect(restored.scheduledOn.toString()).toBe('2026-12-05');
  });

  it('confirms an event occurrence keyed by the event only', () => {
    const due = new Date('2026-12-05T13:00:00.000Z');
    const resolution = ForecastOccurrenceResolution.confirm({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000006',
      occurrence: occurrence({
        dueAt: due,
        eventId,
        id: encodeEventOccurrenceId(eventId),
        ruleId: null,
        ruleVersion: null,
        source: 'event',
      }),
      ownerId,
      transactionId,
    });
    expect(resolution.toSnapshot()).toMatchObject({
      forecastEventId: eventId,
      ruleId: null,
      scheduledOn: null,
      source: 'event',
    });
    expect(resolution.projectedOccurrence().dueAt?.toISOString()).toBe(
      due.toISOString(),
    );
  });

  it('undoes once and increments the version', () => {
    const resolution = ForecastOccurrenceResolution.confirm({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000007',
      occurrence: occurrence(),
      ownerId,
      transactionId,
    });
    resolution.undo(at);
    expect(resolution.isActive).toBe(false);
    expect(resolution.version).toBe(2);
    expect(() => {
      resolution.undo(at);
    }).toThrow(OccurrenceResolutionUndoneError);
  });

  it('refuses a confirmation without a transaction and mismatched columns', () => {
    const value = ForecastOccurrenceResolution.confirm({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000008',
      occurrence: occurrence(),
      ownerId,
      transactionId,
    }).toSnapshot();
    expect(() =>
      ForecastOccurrenceResolution.restore({ ...value, transactionId: null }),
    ).toThrow(InvalidOccurrenceResolutionError);
    expect(() =>
      ForecastOccurrenceResolution.restore({ ...value, ruleVersion: 3 }),
    ).toThrow(InvalidOccurrenceResolutionError);
    expect(() =>
      ForecastOccurrenceResolution.restore({
        ...value,
        state: 'discarded',
      }),
    ).toThrow(InvalidOccurrenceResolutionError);
  });
});

describe('assertRealizationDate', () => {
  const today = CivilDate.parse('2026-12-01');

  it('accepts today and past dates', () => {
    expect(() => {
      assertRealizationDate(today, today);
    }).not.toThrow();
    expect(() => {
      assertRealizationDate(CivilDate.parse('2025-01-31'), today);
    }).not.toThrow();
  });

  it('refuses a future date', () => {
    expect(() => {
      assertRealizationDate(CivilDate.parse('2026-12-02'), today);
    }).toThrow(FutureRealizationDateError);
  });
});

describe('discard and reschedule (US-063)', () => {
  it('discards without a transaction and keeps the projected copy', () => {
    const resolution = ForecastOccurrenceResolution.discard({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000011',
      occurrence: occurrence(),
      ownerId,
    });
    expect(resolution.toSnapshot()).toMatchObject({
      rescheduledOn: null,
      scheduledOn: '2026-12-05',
      state: 'discarded',
      transactionId: null,
      version: 1,
    });
    expect(resolution.resolutionState).toBe('discarded');
    expect(resolution.rescheduledOn).toBeNull();
    expect(resolution.projectedOccurrence().scheduledOn.toString()).toBe(
      '2026-12-05',
    );
  });

  it('reschedules keeping the identity of the original date', () => {
    const resolution = ForecastOccurrenceResolution.reschedule({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000012',
      occurrence: occurrence(),
      on: CivilDate.parse('2027-01-10'),
      ownerId,
    });
    const value = resolution.toSnapshot();
    expect(value).toMatchObject({
      rescheduledOn: '2027-01-10',
      scheduledOn: '2026-12-05',
      state: 'rescheduled',
      transactionId: null,
    });
    const moved = resolution.projectedOccurrence();
    expect(moved.id).toBe(occurrence().id);
    expect(moved.scheduledOn.toString()).toBe('2027-01-10');
    // Same resolution key as the original date: confirmed at most once.
    expect(resolutionKeyOf(moved)).toBe(resolutionKeyOf(occurrence()));
  });

  it('refuses to reschedule an event occurrence and inconsistent snapshots', () => {
    expect(() =>
      ForecastOccurrenceResolution.reschedule({
        createdAt: at,
        id: '00000000-0000-4000-8000-000000000013',
        occurrence: occurrence({
          eventId,
          id: encodeEventOccurrenceId(eventId),
          ruleId: null,
          ruleVersion: null,
          source: 'event',
        }),
        on: CivilDate.parse('2027-01-10'),
        ownerId,
      }),
    ).toThrow(InvalidOccurrenceResolutionError);
    const discarded = ForecastOccurrenceResolution.discard({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000014',
      occurrence: occurrence(),
      ownerId,
    }).toSnapshot();
    expect(() =>
      ForecastOccurrenceResolution.restore({
        ...discarded,
        rescheduledOn: '2027-01-10',
      }),
    ).toThrow(InvalidOccurrenceResolutionError);
    expect(() =>
      ForecastOccurrenceResolution.restore({
        ...discarded,
        state: 'rescheduled',
      }),
    ).toThrow(InvalidOccurrenceResolutionError);
  });
});

describe('assertRescheduleDate', () => {
  const today = CivilDate.parse('2026-11-30');

  it('accepts today and the last day before the horizon end', () => {
    expect(() => {
      assertRescheduleDate(today, today);
    }).not.toThrow();
    expect(() => {
      assertRescheduleDate(CivilDate.parse('2027-11-29'), today);
    }).not.toThrow();
  });

  it('refuses yesterday and today + 12 months', () => {
    expect(() => {
      assertRescheduleDate(CivilDate.parse('2026-11-29'), today);
    }).toThrow(InvalidRescheduleDateError);
    expect(() => {
      assertRescheduleDate(CivilDate.parse('2027-11-30'), today);
    }).toThrow(InvalidRescheduleDateError);
  });
});

describe('reactivate (US-063)', () => {
  it('brings back only an undone reschedule, with a new version', () => {
    const resolution = ForecastOccurrenceResolution.reschedule({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000021',
      occurrence: occurrence(),
      on: CivilDate.parse('2027-01-10'),
      ownerId,
    });
    expect(() => {
      resolution.reactivate();
    }).toThrow(InvalidOccurrenceResolutionError);
    resolution.undo(at);
    resolution.reactivate();
    expect(resolution.isActive).toBe(true);
    expect(resolution.version).toBe(3);
    const discarded = ForecastOccurrenceResolution.discard({
      createdAt: at,
      id: '00000000-0000-4000-8000-000000000022',
      occurrence: occurrence(),
      ownerId,
    });
    discarded.undo(at);
    expect(() => {
      discarded.reactivate();
    }).toThrow(InvalidOccurrenceResolutionError);
  });
});

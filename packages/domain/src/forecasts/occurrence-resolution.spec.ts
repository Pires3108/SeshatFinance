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
  ForecastOccurrenceResolution,
  FutureRealizationDateError,
  InvalidOccurrenceResolutionError,
  OccurrenceResolutionUndoneError,
} from './occurrence-resolution.js';
import type { ProjectedOccurrence } from './projection.js';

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

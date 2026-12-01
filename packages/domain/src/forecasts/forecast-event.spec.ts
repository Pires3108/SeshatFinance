import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  dueInstant,
  ForecastEvent,
  ForecastEventExpiredError,
  ForecastEventLifecycleError,
  forecastEventStatus,
  InvalidForecastEventError,
  type ForecastEventDue,
  type ForecastEventTerms,
} from './forecast-event.js';
import { forecastHorizon } from './forecast-horizon.js';
import { decodeOccurrenceId } from './occurrence-id.js';
import { OPTIONAL_EXPIRY_MS } from './overdue.js';
import {
  projectEvent,
  projectOccurrences,
  resolveEventOccurrence,
  resolveOccurrence,
} from './projection.js';
import { RecurrenceRule } from './recurrence-rule.js';

const brl = Currency.create('BRL', 2);
const d = (value: string): CivilDate => CivilDate.parse(value);
const today = d('2026-11-30');
const created = new Date('2026-11-30T15:00:00.000Z');
const eventId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const terms: ForecastEventTerms = {
  accountId: null,
  amount: Money.fromDecimal('100.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  description: 'Freela',
  kind: 'income',
  mandatory: false,
  subcategoryId: null,
};

function event(
  due: ForecastEventDue,
  changes: Partial<ForecastEventTerms> = {},
  timeZone = 'America/Sao_Paulo',
  id = eventId,
  eventToday = today,
): ForecastEvent {
  return ForecastEvent.create({
    createdAt: created,
    due,
    id,
    ownerId: 'owner-id',
    terms: { ...terms, ...changes },
    timeZone,
    today: eventToday,
  });
}

const on = (value: string): ForecastEventDue => ({ at: null, on: d(value) });
const later = (ms: number): Date => new Date(created.getTime() + ms);

describe('future events (US-061, RF-059, ADR-045)', () => {
  it('registers an optional income of 100,00 BRL as active version 1', () => {
    const item = event(on('2026-12-10'));
    expect(item.toSnapshot()).toMatchObject({
      amount: { amount: '100.00' },
      dueAt: null,
      dueOn: '2026-12-10',
      kind: 'income',
      lifecycle: 'active',
      mandatory: false,
      timeZone: 'America/Sao_Paulo',
      version: 1,
    });
    expect(ForecastEvent.restore(item.toSnapshot()).toSnapshot()).toEqual(
      item.toSnapshot(),
    );
  });

  it('accepts a due date from today to the last day of the horizon', () => {
    expect(event(on('2026-11-30')).due?.on.toString()).toBe('2026-11-30');
    expect(event(on('2027-11-29')).due?.on.toString()).toBe('2027-11-29');
    expect(() => event(on('2026-11-29'))).toThrow(InvalidForecastEventError);
    expect(() => event(on('2027-11-30'))).toThrow(InvalidForecastEventError);
    expect(event(null).due).toBeNull();
  });

  it('requires the due instant to fall on the due date in the event zone', () => {
    const at = new Date('2026-12-11T02:30:00.000Z'); // 10/12 23:30 in São Paulo
    expect(event({ at, on: d('2026-12-10') }).due?.at?.toISOString()).toBe(
      at.toISOString(),
    );
    expect(() => event({ at, on: d('2026-12-11') })).toThrow(
      InvalidForecastEventError,
    );
  });

  it('validates the terms like a transaction', () => {
    expect(() =>
      event(null, { amount: Money.fromDecimal('0.00', brl) }),
    ).toThrow(InvalidForecastEventError);
    expect(() =>
      event(null, { counterpartyId: 'c', counterpartyName: 'Cliente' }),
    ).toThrow(InvalidForecastEventError);
    expect(() => event(null, { subcategoryId: 's' })).toThrow(
      InvalidForecastEventError,
    );
    expect(() => event(null, { description: '  ' })).toThrow(
      InvalidForecastEventError,
    );
    expect(() => event(null, {}, '-03:00')).toThrow(InvalidForecastEventError);
  });

  describe('due instant', () => {
    it('is the start of the next local day for a date (São Paulo)', () => {
      expect(dueInstant(event(on('2026-12-10')))?.toISOString()).toBe(
        '2026-12-11T03:00:00.000Z',
      );
    });

    it('is the exact instant when there is one', () => {
      const at = new Date('2026-12-10T13:00:00.000Z');
      expect(
        dueInstant(event({ at, on: d('2026-12-10') }))?.toISOString(),
      ).toBe(at.toISOString());
    });

    it('is null for an undated event', () => {
      expect(dueInstant(event(null))).toBeNull();
    });

    it('follows New York DST and counts 48 elapsed hours, not civil days', () => {
      const ny = (date: string): ForecastEvent =>
        event(on(date), {}, 'America/New_York', eventId, d('2027-03-01'));
      // 2027-03-14 02:00 EST → 03:00 EDT.
      expect(dueInstant(ny('2027-03-13'))?.toISOString()).toBe(
        '2027-03-14T05:00:00.000Z',
      );
      expect(dueInstant(ny('2027-03-14'))?.toISOString()).toBe(
        '2027-03-15T04:00:00.000Z',
      );
      const due = dueInstant(ny('2027-03-13'));
      if (due === null) throw new Error('dated');
      const limit = new Date(due.getTime() + OPTIONAL_EXPIRY_MS);
      // 48 h later it is 01:00 local, not midnight of 16/03.
      expect(limit.toISOString()).toBe('2027-03-16T05:00:00.000Z');
      expect(
        forecastEventStatus(ny('2027-03-13'), new Date(limit.getTime() - 1)),
      ).toBe('overdue');
      expect(forecastEventStatus(ny('2027-03-13'), limit)).toBe('expired');
    });
  });

  it('gives optional and mandatory events of the same date different cycles', () => {
    const optional = event(on('2026-12-01'));
    const mandatory = event(on('2026-12-01'), { mandatory: true });
    const due = new Date('2026-12-02T03:00:00.000Z');
    const at = (ms: number): Date => new Date(due.getTime() + ms);
    expect(forecastEventStatus(optional, at(-1))).toBe('upcoming');
    expect(forecastEventStatus(mandatory, at(-1))).toBe('upcoming');
    expect(forecastEventStatus(optional, at(0))).toBe('overdue');
    expect(forecastEventStatus(mandatory, at(0))).toBe('overdue');
    expect(forecastEventStatus(optional, at(OPTIONAL_EXPIRY_MS))).toBe(
      'expired',
    );
    expect(forecastEventStatus(mandatory, at(OPTIONAL_EXPIRY_MS))).toBe(
      'overdue',
    );
  });

  it('never expires an undated optional event as the clock advances', () => {
    const undated = event(null);
    for (const ms of [0, OPTIONAL_EXPIRY_MS, 400 * 86_400_000]) {
      expect(forecastEventStatus(undated, later(ms))).toBe('undated');
    }
    expect(undated.lifecycle).toBe('active');
  });

  describe('changes', () => {
    it('updates the terms of an active event and increments the version', () => {
      const item = event(on('2026-12-10'));
      item.update({ ...item.terms(), description: 'Freela grande' }, later(1));
      expect(item.version).toBe(2);
      expect(item.terms().description).toBe('Freela grande');
      expect(item.due?.on.toString()).toBe('2026-12-10');
    });

    it('reschedules from today on within the horizon and keeps the occurrence id', () => {
      const item = event(on('2026-12-10'));
      item.reschedule(on('2027-01-15'), today, later(1));
      expect(item.due?.on.toString()).toBe('2027-01-15');
      expect(item.version).toBe(2);
      expect(() => {
        item.reschedule(on('2026-11-29'), today, later(2));
      }).toThrow(InvalidForecastEventError);
      expect(() => {
        item.reschedule(on('2027-11-30'), today, later(2));
      }).toThrow(InvalidForecastEventError);
      item.reschedule(null, today, later(3));
      expect(item.due).toBeNull();
      expect(item.version).toBe(3);
    });

    it('archives, restores, trashes and restores from the trash', () => {
      const item = event(on('2026-12-10'));
      item.archive(later(1));
      expect(item.lifecycle).toBe('archived');
      expect(() => {
        item.update(item.terms(), later(2));
      }).toThrow(ForecastEventLifecycleError);
      item.trash(later(2));
      expect(item.lifecycle).toBe('trashed');
      expect(() => {
        item.reschedule(on('2027-01-01'), today, later(3));
      }).toThrow(ForecastEventLifecycleError);
      item.restoreFromTrash(later(3));
      expect(item.lifecycle).toBe('archived');
      item.restore(later(4));
      expect(item.lifecycle).toBe('active');
      expect(item.version).toBe(5);
      expect(() => {
        item.restore(later(5));
      }).toThrow(ForecastEventLifecycleError);
      expect(() => {
        item.restoreFromTrash(later(5));
      }).toThrow(ForecastEventLifecycleError);
      item.trash(later(5));
      expect(() => {
        item.trash(later(6));
      }).toThrow(ForecastEventLifecycleError);
      item.restoreFromTrash(later(6));
      expect(item.lifecycle).toBe('active');
    });

    it('brings an archived event back to the active list when rescheduled', () => {
      const item = event(on('2026-12-10'));
      item.archive(later(1));
      item.reschedule(on('2027-02-01'), today, later(2));
      expect(item.lifecycle).toBe('active');
      expect(item.toSnapshot().archivedAt).toBeNull();
    });

    it('restores an archived event only while it is undated or not expired', () => {
      // Due 2026-12-01 (date only): due instant 2026-12-02T03:00Z.
      const due = new Date('2026-12-02T03:00:00.000Z').getTime();
      const optional = event(on('2026-12-01'));
      optional.archive(later(1));
      expect(() => {
        optional.restore(new Date(due + OPTIONAL_EXPIRY_MS));
      }).toThrow(ForecastEventExpiredError);
      expect(optional.lifecycle).toBe('archived');
      optional.restore(new Date(due + OPTIONAL_EXPIRY_MS - 1));
      expect(optional.lifecycle).toBe('active');

      const mandatory = event(on('2026-12-01'), { mandatory: true });
      mandatory.archive(later(1));
      mandatory.restore(new Date(due + 100 * OPTIONAL_EXPIRY_MS));
      expect(mandatory.lifecycle).toBe('active');

      const undated = event(null);
      undated.archive(later(1));
      undated.restore(new Date(due + 100 * OPTIONAL_EXPIRY_MS));
      expect(undated.lifecycle).toBe('active');

      const expired = event(on('2026-12-01'));
      expired.archive(later(1));
      expired.reschedule(
        on('2027-01-10'),
        d('2026-12-20'),
        new Date(due + 20 * OPTIONAL_EXPIRY_MS),
      );
      expect(expired.lifecycle).toBe('active');
    });

    it('refuses a change older than the last one', () => {
      const item = event(null);
      expect(() => {
        item.archive(later(-1));
      }).toThrow(InvalidForecastEventError);
    });
  });

  it('refuses snapshots whose lifecycle instants do not match', () => {
    const snapshot = event(null).toSnapshot();
    expect(() =>
      ForecastEvent.restore({ ...snapshot, lifecycle: 'archived' }),
    ).toThrow(InvalidForecastEventError);
    expect(() =>
      ForecastEvent.restore({ ...snapshot, dueAt: created, dueOn: null }),
    ).toThrow(InvalidForecastEventError);
  });

  describe('projection source (ADR-045)', () => {
    const horizon = forecastHorizon(today);

    it('projects an active dated event with id e.<uuid>', () => {
      const at = new Date('2026-12-10T13:00:00.000Z');
      const [item] = projectOccurrences(
        { events: [event({ at, on: d('2026-12-10') })], recurrences: [] },
        horizon,
      );
      expect(item).toMatchObject({
        dueAt: at,
        eventId,
        id: `e.${eventId}`,
        kind: 'income',
        mandatory: false,
        ruleId: null,
        ruleVersion: null,
        source: 'event',
        timeZone: 'America/Sao_Paulo',
      });
      expect(item?.scheduledOn.toString()).toBe('2026-12-10');
      expect(item?.amount.toDecimal()).toBe('100.00');
      expect(decodeOccurrenceId(item?.id ?? '')).toEqual({
        eventId,
        source: 'event',
      });
    });

    it('leaves out undated, archived, trashed, resolved and out-of-window events', () => {
      const archived = event(on('2026-12-10'));
      archived.archive(later(1));
      const trashed = event(on('2026-12-10'));
      trashed.trash(later(1));
      expect(projectEvent(event(null), horizon)).toBeNull();
      expect(projectEvent(archived, horizon)).toBeNull();
      expect(projectEvent(trashed, horizon)).toBeNull();
      expect(
        projectEvent(event(on('2026-12-10')), {
          from: d('2026-12-11'),
          toExclusive: d('2027-01-01'),
        }),
      ).toBeNull();
      expect(
        projectEvent(event(on('2026-12-10')), {
          from: d('2026-12-01'),
          toExclusive: d('2026-12-10'),
        }),
      ).toBeNull();
      expect(
        projectOccurrences(
          { events: [event(on('2026-12-10'))], recurrences: [] },
          horizon,
          new Set([`e.${eventId}`]),
        ),
      ).toHaveLength(0);
    });

    it('orders events among recurrences and counts them against the limit', () => {
      const rule = RecurrenceRule.create({
        createdAt: created,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        ownerId: 'owner-id',
        startOn: d('2026-12-05'),
        terms: {
          ...terms,
          customUnit: null,
          endOn: null,
          frequency: 'monthly',
          intervalCount: 1,
          missingDayPolicy: 'last-valid-day',
          occurrenceCount: 2,
        },
        timeZone: 'America/Sao_Paulo',
      });
      const items = projectOccurrences(
        { events: [event(on('2026-12-10'))], recurrences: [rule] },
        horizon,
      );
      expect(items.map((item) => item.source)).toEqual([
        'recurrence',
        'event',
        'recurrence',
      ]);
      expect(() =>
        projectOccurrences(
          { events: [event(on('2026-12-10'))], recurrences: [rule] },
          horizon,
          new Set<string>(),
          2,
        ),
      ).toThrow(/more than 2/u);
    });

    it('resolves the occurrence of an active dated event only', () => {
      const item = event(on('2026-12-10'));
      const parts = decodeOccurrenceId(`e.${eventId}`);
      expect(resolveEventOccurrence(item, parts)?.id).toBe(`e.${eventId}`);
      expect(
        resolveEventOccurrence(
          item,
          decodeOccurrenceId('e.ffffffff-ffff-4fff-8fff-ffffffffffff'),
        ),
      ).toBeNull();
      expect(resolveEventOccurrence(event(null), parts)).toBeNull();
      item.archive(later(1));
      expect(resolveEventOccurrence(item, parts)).toBeNull();
      const rule = RecurrenceRule.create({
        createdAt: created,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        ownerId: 'owner-id',
        startOn: d('2026-12-05'),
        terms: {
          ...terms,
          customUnit: null,
          endOn: null,
          frequency: 'monthly',
          intervalCount: 1,
          missingDayPolicy: 'last-valid-day',
          occurrenceCount: null,
        },
        timeZone: 'America/Sao_Paulo',
      });
      expect(resolveOccurrence(rule, parts)).toBeNull();
    });
  });
});

import { describe, expect, it } from 'vitest';

import {
  buildCreateEventBody,
  buildRescheduleBody,
  buildUpdateEventBody,
  REALIZED_EVENT,
  editEventInputOf,
  eventConflictText,
  eventLifecycleActions,
  eventStatusText,
  formatDue,
  horizonEnd,
  isForecastEventList,
  isOverdueObligation,
  isRealizedEvent,
  needsReschedule,
  rescheduleInputOf,
  zonedInstant,
  type EventFormInput,
  type ForecastEvent,
} from './event-presentation';

function event(overrides: Partial<ForecastEvent> = {}): ForecastEvent {
  return {
    accountId: null,
    amount: '100.00',
    archivedAt: null,
    categoryId: null,
    costCenterId: null,
    counterpartyId: null,
    counterpartyName: null,
    createdAt: '2026-12-01T12:00:00.000Z',
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    description: 'Bônus',
    dueAt: null,
    dueInstant: '2027-01-06T03:00:00.000Z',
    dueOn: '2027-01-05',
    id: '5d1f7c1e-6c1a-4f0b-9a63-2c6f0e7b8d11',
    kind: 'income',
    lifecycle: 'active',
    mandatory: false,
    occurrenceId: 'e.5d1f7c1e-6c1a-4f0b-9a63-2c6f0e7b8d11',
    realizedTransactionId: null,
    status: 'upcoming',
    subcategoryId: null,
    timeZone: 'America/Sao_Paulo',
    trashedAt: null,
    updatedAt: '2026-12-01T12:00:00.000Z',
    version: 1,
    ...overrides,
  };
}

const form: EventFormInput = {
  accountId: '',
  amount: '100,00',
  categoryId: '',
  costCenterId: '',
  counterpartyName: '',
  currencyCode: 'BRL',
  description: ' Bônus ',
  dueMode: 'date',
  dueOn: '2027-01-05',
  dueTime: '',
  kind: 'income',
  mandatory: false,
  subcategoryId: '',
};

describe('eventStatusText', () => {
  it('names every status in words, never by color only', () => {
    expect(eventStatusText('upcoming', false)).toBe('Previsto');
    expect(eventStatusText('overdue', true)).toBe(
      'Vencida — continua pendente até você resolver',
    );
    expect(eventStatusText('overdue', false)).toBe(
      'Vencida — sai da lista em 48 horas',
    );
    expect(eventStatusText('expired', false)).toBe(
      'Expirado (arquivado da lista ativa)',
    );
    expect(eventStatusText('undated', true)).toBe('Sem data — não expira');
  });

  it('flags only an overdue obligation', () => {
    expect(isOverdueObligation({ mandatory: true, status: 'overdue' })).toBe(
      true,
    );
    expect(isOverdueObligation({ mandatory: false, status: 'overdue' })).toBe(
      false,
    );
    expect(isOverdueObligation({ mandatory: true, status: 'upcoming' })).toBe(
      false,
    );
  });
});

describe('due formatting', () => {
  it('shows the date, the time in the event zone, or "Sem data"', () => {
    expect(formatDue(event())).toBe('05/01/2027');
    expect(formatDue(event({ dueAt: '2027-01-05T17:30:00.000Z' }))).toBe(
      '05/01/2027 às 14:30',
    );
    expect(formatDue(event({ dueAt: null, dueOn: null }))).toBe('Sem data');
  });

  it('builds an instant with the zone offset that falls on the date', () => {
    expect(zonedInstant('2027-01-05', '14:30', 'America/Sao_Paulo')).toBe(
      '2027-01-05T14:30:00-03:00',
    );
    expect(zonedInstant('2027-07-05', '09:00', 'Europe/Lisbon')).toBe(
      '2027-07-05T09:00:00+01:00',
    );
    expect(zonedInstant('2027-01-05', '23:59', 'UTC')).toBe(
      '2027-01-05T23:59:00+00:00',
    );
    expect(zonedInstant('2027-02-30', '10:00', 'UTC')).toBeNull();
    expect(zonedInstant('2027-01-05', '25:00', 'UTC')).toBeNull();
  });

  it('ends the 12-month horizon on the same day next year, or the last day', () => {
    expect(horizonEnd('2026-12-01')).toBe('2027-12-01');
    expect(horizonEnd('2028-02-29')).toBe('2029-02-28');
  });
});

describe('buildCreateEventBody', () => {
  it('names the date field when the date is outside the allowed window', () => {
    const window = { max: '2027-11-30', min: '2026-12-01' };
    for (const dueOn of ['2026-11-30', '2027-12-01']) {
      expect(
        buildCreateEventBody({ ...form, dueOn }, 'America/Sao_Paulo', window),
      ).toEqual({
        field: 'due-on',
        ok: false,
        text: 'A data do evento deve estar entre 01/12/2026 e 30/11/2027.',
      });
    }
    expect(buildCreateEventBody(form, 'America/Sao_Paulo', window).ok).toBe(
      true,
    );
  });

  it('builds a dated optional income with a decimal string amount', () => {
    const built = buildCreateEventBody(form, 'America/Sao_Paulo');
    expect(built).toEqual({
      body: {
        accountId: null,
        amount: '100.00',
        categoryId: null,
        costCenterId: null,
        counterpartyName: null,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: 'Bônus',
        dueAt: null,
        dueOn: '2027-01-05',
        kind: 'income',
        mandatory: false,
        subcategoryId: null,
      },
      ok: true,
    });
  });

  it('sends the time with the zone offset, or no date at all', () => {
    const timed = buildCreateEventBody(
      { ...form, dueTime: '14:30' },
      'America/Sao_Paulo',
    );
    expect(timed.ok && timed.body.dueAt).toBe('2027-01-05T14:30:00-03:00');
    const undated = buildCreateEventBody(
      { ...form, dueMode: 'none', dueOn: '2027-01-05', dueTime: '10:00' },
      null,
    );
    expect(undated.ok && [undated.body.dueOn, undated.body.dueAt]).toEqual([
      null,
      null,
    ]);
  });

  it('names the field of each validation error', () => {
    expect(buildCreateEventBody({ ...form, description: ' ' }, null)).toEqual(
      expect.objectContaining({ field: 'description', ok: false }),
    );
    expect(buildCreateEventBody({ ...form, amount: '0' }, null)).toEqual(
      expect.objectContaining({ field: 'amount', ok: false }),
    );
    expect(buildCreateEventBody({ ...form, amount: '1,234' }, null)).toEqual(
      expect.objectContaining({ field: 'amount', ok: false }),
    );
    expect(buildCreateEventBody({ ...form, dueOn: '' }, null)).toEqual(
      expect.objectContaining({ field: 'due-on', ok: false }),
    );
    expect(buildCreateEventBody({ ...form, dueTime: '14h' }, null)).toEqual(
      expect.objectContaining({ field: 'due-time', ok: false }),
    );
    // A time needs the profile zone to become an instant.
    expect(buildCreateEventBody({ ...form, dueTime: '14:30' }, null)).toEqual(
      expect.objectContaining({ field: 'due-time', ok: false }),
    );
  });
});

describe('buildUpdateEventBody', () => {
  it('sends terms only, amount always with its currency', () => {
    const built = buildUpdateEventBody(
      { ...editEventInputOf(event()), amount: '150,5' },
      event(),
    );
    expect(built).toEqual({
      body: {
        amount: '150.5',
        counterpartyName: null,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: 'Bônus',
        kind: 'income',
        mandatory: false,
      },
      ok: true,
    });
  });

  it('keeps a listed counterparty and the linked account currency', () => {
    const linked = event({
      accountId: '9b2c1f0e-3d4a-4b5c-8d6e-7f8091a2b3c4',
      counterpartyId: '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d',
      counterpartyName: 'Empresa',
    });
    const built = buildUpdateEventBody(editEventInputOf(linked), linked);
    expect(built.ok && 'counterpartyName' in built.body).toBe(false);
    expect(
      buildUpdateEventBody(
        { ...editEventInputOf(linked), currencyCode: 'USD' },
        linked,
      ),
    ).toEqual(expect.objectContaining({ field: 'currency', ok: false }));
  });
});

describe('buildRescheduleBody', () => {
  it('starts from the current due date and time in the event zone', () => {
    expect(
      rescheduleInputOf(event({ dueAt: '2027-01-05T17:30:00.000Z' })),
    ).toEqual({ dueOn: '2027-01-05', dueTime: '14:30', mode: 'date' });
    expect(rescheduleInputOf(event({ dueOn: null }))).toEqual({
      dueOn: '',
      dueTime: '',
      mode: 'none',
    });
  });

  it('moves to a date and time, or removes the due date', () => {
    expect(
      buildRescheduleBody(
        { dueOn: '2027-03-10', dueTime: '08:15', mode: 'date' },
        'America/Sao_Paulo',
      ),
    ).toEqual({
      body: { dueAt: '2027-03-10T08:15:00-03:00', dueOn: '2027-03-10' },
      ok: true,
    });
    expect(
      buildRescheduleBody(
        { dueOn: '2027-03-10', dueTime: '', mode: 'none' },
        'UTC',
      ),
    ).toEqual({ body: { due: null }, ok: true });
    expect(
      buildRescheduleBody({ dueOn: '', dueTime: '', mode: 'date' }, 'UTC'),
    ).toEqual(expect.objectContaining({ field: 'due-on', ok: false }));
  });
});

describe('lists', () => {
  it('offers the lifecycle actions of each list', () => {
    const actions = (
      lifecycle: ForecastEvent['lifecycle'],
      status: ForecastEvent['status'] = 'upcoming',
    ): string[] =>
      eventLifecycleActions({ lifecycle, status }).map((item) => item.action);
    expect(actions('active')).toEqual(['archive', 'trash']);
    expect(actions('archived')).toEqual(['restore', 'trash']);
    expect(actions('archived', 'undated')).toEqual(['restore', 'trash']);
    expect(actions('trashed')).toEqual(['restore-from-trash']);
  });

  it('offers rescheduling, not restoring, once an event expired', () => {
    // Listed among the archived while its stored lifecycle is still active.
    for (const lifecycle of ['active', 'archived'] as const) {
      expect(
        eventLifecycleActions({ lifecycle, status: 'expired' }).map(
          (item) => item.action,
        ),
      ).toEqual(['trash']);
      expect(needsReschedule({ lifecycle, status: 'expired' })).toBe(true);
    }
    expect(needsReschedule({ lifecycle: 'archived', status: 'overdue' })).toBe(
      false,
    );
    expect(needsReschedule({ lifecycle: 'trashed', status: 'expired' })).toBe(
      false,
    );
  });

  it('validates the API list and refuses a numeric amount', () => {
    expect(isForecastEventList([event(), event({ dueOn: null })])).toBe(true);
    expect(isForecastEventList([{ ...event(), amount: 100 }])).toBe(false);
    expect(isForecastEventList([event({ status: 'done' as never })])).toBe(
      false,
    );
    expect(isForecastEventList(null)).toBe(false);
  });

  it('tells a realized event apart from a stale version (US-062)', () => {
    expect(isRealizedEvent(event())).toBe(false);
    expect(
      isRealizedEvent(
        event({
          realizedTransactionId: '3c4d5e6f-7081-4293-a4b5-c6d7e8f9a0b1',
        }),
      ),
    ).toBe(true);
    expect(eventConflictText('FORECAST_OCCURRENCE_ALREADY_RESOLVED')).toBe(
      REALIZED_EVENT,
    );
    expect(eventConflictText(undefined)).toBe(
      'O evento mudou; recarregue a página e tente novamente.',
    );
    expect(
      isForecastEventList([
        { ...event(), realizedTransactionId: 7 as unknown as string },
      ]),
    ).toBe(false);
  });
});

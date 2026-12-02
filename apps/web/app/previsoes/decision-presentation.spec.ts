import { describe, expect, it } from 'vitest';

import {
  appendPage,
  buildRescheduleOccurrenceBody,
  decisionErrorOf,
  decisionUndoneText,
  defaultRescheduleOn,
  discardedText,
  isDecidable,
  isOccurrencePage,
  isPastDue,
  occurrencePageErrorOf,
  occurrencePagePath,
  occurrenceStatusLabel,
  projectedStatusLabel,
  rescheduleBounds,
  rescheduledFromText,
  rescheduledText,
  undoDecisionErrorOf,
  undoDecisionLabel,
  type ListedOccurrence,
} from './decision-presentation';

function listed(overrides: Partial<ListedOccurrence> = {}): ListedOccurrence {
  return {
    accountId: null,
    amount: '1500.00',
    categoryId: null,
    costCenterId: null,
    counterpartyId: null,
    counterpartyName: null,
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    description: 'Aluguel',
    dueAt: null,
    eventId: null,
    id: 'r.c722103a-e28a-482c-b6e9-e3320d8a44e3.1.2026-11-20',
    kind: 'expense',
    mandatory: true,
    rescheduledFrom: null,
    ruleId: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
    ruleVersion: 1,
    scheduledOn: '2026-11-20',
    source: 'recurrence',
    status: 'overdue',
    subcategoryId: null,
    timeZone: 'America/Sao_Paulo',
    ...overrides,
  };
}

describe('occurrence pages', () => {
  it('accepts a page and rejects a malformed one', () => {
    expect(isOccurrencePage({ items: [listed()], nextCursor: 'abc' })).toBe(
      true,
    );
    expect(isOccurrencePage({ items: [], nextCursor: null })).toBe(true);
    expect(isOccurrencePage({ items: [], nextCursor: '' })).toBe(false);
    expect(
      isOccurrencePage({
        items: [listed({ status: 'late' as never })],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      isOccurrencePage({
        items: [listed({ amount: '1e3' })],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      isOccurrencePage({
        items: [listed({ rescheduledFrom: '20/11/2026' })],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      isOccurrencePage({ items: [listed({ ruleId: null })], nextCursor: null }),
    ).toBe(false);
    expect(
      isOccurrencePage({ items: [listed({ id: '../x' })], nextCursor: null }),
    ).toBe(false);
    expect(isOccurrencePage(null)).toBe(false);
  });

  it('builds the BFF path with the page size and the cursor', () => {
    expect(occurrencePagePath('pending', null)).toBe(
      '/api/forecast/occurrences/pending?limit=50',
    );
    expect(occurrencePagePath('archived', 'a=b')).toBe(
      '/api/forecast/occurrences/archived?limit=50&cursor=a%3Db',
    );
  });

  it('appends the next page without repeating an id', () => {
    const a = listed({ id: 'r.a' });
    const b = listed({ id: 'r.b' });
    const c = listed({ id: 'r.c' });
    expect(appendPage([a, b], [b, c]).map((item) => item.id)).toEqual([
      'r.a',
      'r.b',
      'r.c',
    ]);
  });

  it('explains a failed page in pt-BR', () => {
    expect(occurrencePageErrorOf(401)).toContain('Entre novamente');
    expect(occurrencePageErrorOf(422)).toContain('demais');
    expect(occurrencePageErrorOf(503)).toContain('Tente novamente');
  });
});

describe('status in words', () => {
  it('names an overdue obligation "Vencida", in red', () => {
    expect(occurrenceStatusLabel({ mandatory: true }, 'overdue')).toEqual({
      alert: true,
      detail: 'obrigatória, continua pendente até você resolver',
      label: 'Vencida',
    });
  });

  it('names an overdue optional "Vencida" without the alert', () => {
    const label = occurrenceStatusLabel({ mandatory: false }, 'overdue');
    expect(label.label).toBe('Vencida');
    expect(label.alert).toBe(false);
    expect(label.detail).toContain('48 horas');
  });

  it('keeps "Previsto · Obrigatória" for an upcoming occurrence', () => {
    expect(occurrenceStatusLabel({ mandatory: true }, 'upcoming')).toEqual({
      alert: false,
      detail: 'Obrigatória',
      label: 'Previsto',
    });
    expect(occurrenceStatusLabel({ mandatory: false }, 'expired').label).toBe(
      'Arquivada',
    );
    expect(occurrenceStatusLabel({ mandatory: false }, 'undated').label).toBe(
      'Previsto',
    );
  });

  it('is past due before today or once the exact instant passed', () => {
    const now = new Date('2026-11-30T15:00:00.000Z');
    expect(
      isPastDue({ dueAt: null, scheduledOn: '2026-11-29' }, '2026-11-30', now),
    ).toBe(true);
    expect(
      isPastDue({ dueAt: null, scheduledOn: '2026-11-30' }, '2026-11-30', now),
    ).toBe(false);
    expect(
      isPastDue(
        { dueAt: '2026-11-30T15:00:00.000Z', scheduledOn: '2026-11-30' },
        '2026-11-30',
        now,
      ),
    ).toBe(true);
    expect(
      isPastDue(
        { dueAt: '2026-11-30T15:00:00.001Z', scheduledOn: '2026-11-30' },
        '2026-11-30',
        now,
      ),
    ).toBe(false);
    expect(
      projectedStatusLabel(
        { dueAt: null, mandatory: true, scheduledOn: '2026-11-29' },
        '2026-11-30',
        now,
      ).label,
    ).toBe('Vencida');
  });

  it('says where a rescheduled occurrence came from', () => {
    expect(rescheduledFromText({ rescheduledFrom: '2026-11-20' })).toBe(
      'Reagendada de 20/11/2026',
    );
    expect(rescheduledFromText({ rescheduledFrom: null })).toBeNull();
  });

  it('decides only recurrence occurrences here', () => {
    expect(isDecidable({ source: 'recurrence' })).toBe(true);
    expect(isDecidable({ source: 'event' })).toBe(false);
  });
});

describe('reschedule', () => {
  it('allows today until the day before today + 12 months', () => {
    expect(rescheduleBounds('2026-11-30')).toEqual({
      max: '2027-11-29',
      min: '2026-11-30',
    });
    // 29 February: the horizon ends on the last day of February.
    expect(rescheduleBounds('2028-02-29')).toEqual({
      max: '2029-02-27',
      min: '2028-02-29',
    });
  });

  it('defaults to the original date when allowed, else today', () => {
    expect(defaultRescheduleOn('2026-12-10', '2026-11-30')).toBe('2026-12-10');
    expect(defaultRescheduleOn('2026-11-20', '2026-11-30')).toBe('2026-11-30');
  });

  it('checks the date format and leaves the range to the API', () => {
    expect(buildRescheduleOccurrenceBody('2026-12-15')).toEqual({
      body: { on: '2026-12-15' },
      ok: true,
    });
    expect(buildRescheduleOccurrenceBody('')).toMatchObject({ ok: false });
    expect(buildRescheduleOccurrenceBody('2026-02-30')).toMatchObject({
      ok: false,
    });
  });

  it('shows the out-of-range 422 under the date field', () => {
    expect(
      decisionErrorOf(
        'reschedule',
        422,
        'FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE',
        '2026-11-30',
      ),
    ).toEqual({
      field: true,
      text: 'Escolha uma data entre 30/11/2026 e 29/11/2027: de hoje até 12 meses à frente.',
    });
  });
});

describe('decision messages', () => {
  it('maps every public error of discard and reschedule', () => {
    expect(
      decisionErrorOf(
        'discard',
        409,
        'FORECAST_OCCURRENCE_ALREADY_RESOLVED',
        '2026-11-30',
      ),
    ).toEqual({
      reload: true,
      text: 'Esta ocorrência já foi registrada ou descartada.',
    });
    expect(
      decisionErrorOf('discard', 409, undefined, '2026-11-30'),
    ).toMatchObject({ reload: true });
    expect(
      decisionErrorOf(
        'discard',
        422,
        'FORECAST_OCCURRENCE_NOT_RECURRENCE',
        '2026-11-30',
      ).text,
    ).toContain('Eventos futuros');
    expect(
      decisionErrorOf('discard', 404, undefined, '2026-11-30'),
    ).toMatchObject({ reload: true });
    expect(
      decisionErrorOf('reschedule', 400, undefined, '2026-11-30'),
    ).toMatchObject({ field: true });
    expect(
      decisionErrorOf('discard', 401, undefined, '2026-11-30'),
    ).toMatchObject({ unauthorized: true });
    expect(decisionErrorOf('discard', 503, undefined, '2026-11-30')).toEqual({
      retry: true,
      text: 'Não foi possível descartar agora. Tente novamente.',
    });
  });

  it('maps the undo errors', () => {
    expect(
      undoDecisionErrorOf('discard', 404, 'FORECAST_OCCURRENCE_NOT_DISCARDED'),
    ).toEqual({ reload: true, text: 'Não há o descarte para desfazer.' });
    expect(
      undoDecisionErrorOf(
        'reschedule',
        404,
        'FORECAST_OCCURRENCE_NOT_RESCHEDULED',
      ).text,
    ).toBe('Não há o reagendamento para desfazer.');
    expect(undoDecisionErrorOf('discard', 409, undefined)).toMatchObject({
      reload: true,
    });
    expect(undoDecisionErrorOf('discard', 428, undefined)).toMatchObject({
      reload: true,
    });
    expect(undoDecisionErrorOf('reschedule', 503, undefined)).toMatchObject({
      retry: true,
    });
  });

  it('never says the platform paid, received or transferred', () => {
    const texts = [
      discardedText('Aluguel'),
      rescheduledText('Aluguel', '2026-12-15'),
      decisionUndoneText('discard', 'Aluguel', '2026-12-20'),
      decisionUndoneText('reschedule', 'Aluguel', null),
      undoDecisionLabel('discard'),
      undoDecisionLabel('reschedule'),
    ];
    expect(texts).toEqual([
      'Ocorrência descartada: Aluguel. Nada foi lançado e o saldo não mudou.',
      'Ocorrência reagendada: Aluguel agora está prevista para 15/12/2026. Nada foi lançado e o saldo não mudou.',
      'Descarte desfeito: Aluguel voltou para a previsão em 20/12/2026.',
      'Reagendamento desfeito: Aluguel voltou para a previsão.',
      'Desfazer descarte',
      'Desfazer reagendamento',
    ]);
    for (const text of texts)
      expect(text).not.toMatch(/\b(paga|pagou|recebe|recebeu|transfer)/iu);
  });
});

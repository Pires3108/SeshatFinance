import { describe, expect, it } from 'vitest';

import {
  dayBefore,
  forecastErrorMessage,
  formatTotals,
  groupByMonth,
  isForecastView,
  mandatoryText,
  monthLabel,
  occurrenceDateText,
  monthWindow,
  sourceText,
  windowMonths,
  type ForecastOccurrence,
} from './forecast-presentation';

function occurrence(
  scheduledOn: string,
  overrides: Partial<ForecastOccurrence> = {},
): ForecastOccurrence {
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
    id: `occ-${scheduledOn}`,
    kind: 'expense',
    mandatory: true,
    ruleId: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
    ruleVersion: 1,
    rescheduledFrom: null,
    scheduledOn,
    source: 'recurrence',
    subcategoryId: null,
    timeZone: 'America/Sao_Paulo',
    ...overrides,
  };
}

function eventOccurrence(
  scheduledOn: string,
  overrides: Partial<ForecastOccurrence> = {},
): ForecastOccurrence {
  return occurrence(scheduledOn, {
    description: 'Bônus',
    eventId: '5d1f7c1e-6c1a-4f0b-9a63-2c6f0e7b8d11',
    id: 'e.5d1f7c1e-6c1a-4f0b-9a63-2c6f0e7b8d11',
    kind: 'income',
    mandatory: false,
    ruleId: null,
    ruleVersion: null,
    source: 'event',
    ...overrides,
  });
}

describe('months', () => {
  it('names months in pt-BR', () => {
    expect(monthLabel('2027-02')).toBe('Fevereiro de 2027');
    expect(monthLabel('2026-12-15')).toBe('Dezembro de 2026');
  });

  it('lists the months touched by the 12-month horizon', () => {
    const months = windowMonths('2026-12-15', '2027-12-15');
    expect(months).toHaveLength(13);
    expect(months[0]).toBe('2026-12');
    expect(months.at(-1)).toBe('2027-12');
    expect(windowMonths('2026-12-01', '2027-12-01')).toHaveLength(12);
  });

  it('clips a month window to today and to the exclusive horizon end', () => {
    expect(monthWindow('2026-12', '2026-12-15', '2027-12-15')).toEqual({
      from: '2026-12-15',
      to: '2027-01-01',
    });
    expect(monthWindow('2027-12', '2026-12-15', '2027-12-15')).toEqual({
      from: '2027-12-01',
      to: '2027-12-15',
    });
    expect(dayBefore('2027-03-01')).toBe('2027-02-28');
  });
});

describe('groupByMonth', () => {
  it('groups by the month of the scheduled date in date order', () => {
    const groups = groupByMonth([
      occurrence('2027-02-28'),
      occurrence('2027-01-31'),
      occurrence('2027-01-05', { description: 'Salário', kind: 'income' }),
    ]);
    expect(groups.map((group) => group.label)).toEqual([
      'Janeiro de 2027',
      'Fevereiro de 2027',
    ]);
    expect(groups[0]?.occurrences.map((item) => item.scheduledOn)).toEqual([
      '2027-01-05',
      '2027-01-31',
    ]);
  });
});

describe('texts', () => {
  it('formats totals per currency without adding currencies together', () => {
    expect(
      formatTotals([
        {
          currencyCode: 'USD',
          currencyMinorUnitScale: 2,
          expense: '0.00',
          income: '250.50',
        },
        {
          currencyCode: 'BRL',
          currencyMinorUnitScale: 2,
          expense: '3000.00',
          income: '0.00',
        },
      ]),
    ).toEqual([
      { currencyCode: 'BRL', expense: '3.000,00 BRL', income: '0,00 BRL' },
      { currencyCode: 'USD', expense: '0,00 USD', income: '250,50 USD' },
    ]);
  });

  it('states the source and whether it is mandatory in words', () => {
    expect(sourceText(occurrence('2027-01-31'))).toBe('Recorrência: Aluguel');
    expect(sourceText(eventOccurrence('2027-01-05'))).toBe('Evento: Bônus');
    expect(mandatoryText(occurrence('2027-01-31'))).toBe('Obrigatória');
    expect(mandatoryText(occurrence('2027-01-31', { mandatory: false }))).toBe(
      'Opcional',
    );
  });

  it('shows the time of an event in its own zone, pt-BR', () => {
    expect(occurrenceDateText(occurrence('2027-01-31'))).toBe('31/01/2027');
    expect(
      occurrenceDateText(
        eventOccurrence('2027-01-05', { dueAt: '2027-01-05T17:30:00.000Z' }),
      ),
    ).toBe('05/01/2027 às 14:30');
    expect(
      occurrenceDateText(
        eventOccurrence('2027-01-05', {
          dueAt: '2027-01-05T17:30:00.000Z',
          timeZone: 'Europe/Lisbon',
        }),
      ),
    ).toBe('05/01/2027 às 17:30');
  });

  it('maps the public error codes to pt-BR messages', () => {
    expect(forecastErrorMessage(422, 'FORECAST_WINDOW_TOO_LARGE')).toBe(
      'O período tem ocorrências demais. Escolha um intervalo menor.',
    );
    expect(forecastErrorMessage(422, 'FORECAST_TOO_MANY_RULES')).toContain(
      'recorrências demais',
    );
    expect(forecastErrorMessage(422, undefined)).toContain('12 meses');
    expect(forecastErrorMessage(401, undefined)).toContain('Entre novamente');
    expect(forecastErrorMessage(503, undefined)).toContain('indisponível');
  });
});

describe('isForecastView', () => {
  it('accepts the API view and refuses a numeric amount', () => {
    const view = {
      from: '2026-12-01',
      horizonEnd: '2027-12-01',
      occurrences: [occurrence('2027-01-31')],
      to: '2027-02-01',
      totals: [
        {
          currencyCode: 'BRL',
          currencyMinorUnitScale: 2,
          expense: '1500.00',
          income: '0.00',
        },
      ],
    };
    expect(isForecastView(view)).toBe(true);
    expect(
      isForecastView({
        ...view,
        occurrences: [{ ...occurrence('2027-01-31'), amount: 1500 }],
      }),
    ).toBe(false);
    expect(isForecastView(null)).toBe(false);
  });

  it('accepts event occurrences and refuses one without its event', () => {
    const view = {
      from: '2026-12-01',
      horizonEnd: '2027-12-01',
      occurrences: [
        occurrence('2027-01-31'),
        eventOccurrence('2027-01-05', { dueAt: '2027-01-05T17:30:00.000Z' }),
      ],
      to: '2027-02-01',
      totals: [],
    };
    expect(isForecastView(view)).toBe(true);
    expect(
      isForecastView({
        ...view,
        occurrences: [eventOccurrence('2027-01-05', { eventId: null })],
      }),
    ).toBe(false);
    expect(
      isForecastView({
        ...view,
        occurrences: [{ ...occurrence('2027-01-31'), source: 'other' }],
      }),
    ).toBe(false);
  });
});

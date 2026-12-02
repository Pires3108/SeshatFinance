import { describe, expect, it } from 'vitest';

import {
  formatMoney,
  isCivilDate,
  isTemporalView,
  shiftDate,
} from './temporal-contract';

describe('temporal view contract', () => {
  it('moves across short months and rejects impossible civil dates', () => {
    expect(shiftDate('2024-03-31', 'month', -1)).toBe('2024-02-29');
    expect(shiftDate('2024-03-31', 'day', 1)).toBe('2024-04-01');
    expect(isCivilDate('2024-02-30')).toBe(false);
  });

  it('keeps decimal money as text and validates separate currencies', () => {
    expect(formatMoney('12345678901234567890.12', 'BRL', 2)).toBe(
      '12.345.678.901.234.567.890,12 BRL',
    );
    expect(
      isTemporalView({
        period: 'day',
        selectedDate: '2024-03-31',
        timeZone: 'America/Sao_Paulo',
        from: '2024-03-31T03:00:00.000Z',
        to: '2024-04-01T03:00:00.000Z',
        days: [],
        totals: [
          {
            currencyCode: 'BRL',
            currencyMinorUnitScale: 2,
            income: '10.00',
            expense: '1.00',
          },
          {
            currencyCode: 'USD',
            currencyMinorUnitScale: 2,
            income: '5.00',
            expense: '0.00',
          },
        ],
      }),
    ).toBe(true);
  });

  it('reads the forecast occurrence of an entry recorded from a forecast', () => {
    const view = (forecastOccurrenceId: unknown): unknown => ({
      period: 'day',
      selectedDate: '2026-12-02',
      timeZone: 'America/Sao_Paulo',
      from: '2026-12-02T03:00:00.000Z',
      to: '2026-12-03T03:00:00.000Z',
      days: [
        {
          date: '2026-12-02',
          transactions: [
            {
              id: '3c4d5e6f-7081-4293-a4b5-c6d7e8f9a0b1',
              accountId: '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b',
              amount: '55.00',
              currencyCode: 'BRL',
              currencyMinorUnitScale: 2,
              description: 'Bônus esperado',
              kind: 'income',
              occurredAt: '2026-12-02T15:00:00.000Z',
              timeZone: 'America/Sao_Paulo',
              forecastOccurrenceId,
            },
          ],
          totals: [],
        },
      ],
      totals: [],
    });
    expect(isTemporalView(view('e.1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b'))).toBe(
      true,
    );
    expect(isTemporalView(view(null))).toBe(true);
    expect(isTemporalView(view(undefined))).toBe(true);
    expect(isTemporalView(view('../contas'))).toBe(false);
  });
});

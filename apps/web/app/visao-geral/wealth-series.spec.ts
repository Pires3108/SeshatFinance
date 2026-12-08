import { describe, expect, it } from 'vitest';

import {
  bucketCount,
  chartSummary,
  defaultPeriod,
  formatMoney,
  fromUnits,
  inclusivePeriod,
  isWealthSeries,
  parseSeriesFilters,
  periodLabel,
  positionText,
  seriesQuery,
  seriesValidation,
  shortPeriodLabel,
  sumDecimals,
  toggleSeriesId,
  toUnits,
  type SeriesBucket,
  type SeriesCurrency,
  type SeriesFilters,
} from './wealth-series';

const ACCOUNT = '1f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const CATEGORY = '3f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const BRL = { currencyCode: 'BRL', currencyMinorUnitScale: 2 } as const;

function bucket(overrides: Partial<SeriesBucket> = {}): SeriesBucket {
  return {
    period: '2025-03',
    from: '2025-03-01',
    to: '2025-04-01',
    income: '0.00',
    expense: '0.00',
    net: '0.00',
    balance: '0.00',
    investmentContributions: '0.00',
    investmentRedemptions: '0.00',
    investmentNetFlow: '0.00',
    investmentPosition: '0.00',
    positionUnavailable: false,
    positionMissingCount: 0,
    ...overrides,
  };
}

function filters(overrides: Partial<SeriesFilters> = {}): SeriesFilters {
  return {
    granularity: 'month',
    from: '2025-01-01',
    to: '2026-01-01',
    ids: { accountId: [], categoryId: [] },
    ...overrides,
  };
}

describe('series filters in the page URL', () => {
  it('reads granularity, period and ids and drops anything else', () => {
    const parsed = parseSeriesFilters(
      new URLSearchParams(
        `granularity=year&from=2020-01-01&to=2025-01-01&accountId=${ACCOUNT.toUpperCase()}&accountId=abc&categoryId=${CATEGORY}&description=Aluguel&amount=10`,
      ),
    );

    expect(parsed).toEqual({
      granularity: 'year',
      from: '2020-01-01',
      to: '2025-01-01',
      ids: { accountId: [ACCOUNT], categoryId: [CATEGORY] },
    });
    expect(seriesQuery(parsed)).toBe(
      `granularity=year&from=2020-01-01&to=2025-01-01&accountId=${ACCOUNT}&categoryId=${CATEGORY}`,
    );
  });

  it('defaults to monthly and an unknown period for malformed values', () => {
    const parsed = parseSeriesFilters({
      granularity: 'week',
      from: '2025-02-30',
      to: '2025-03-01',
    });

    expect(parsed.granularity).toBe('month');
    expect(parsed.from).toBeNull();
    expect(seriesQuery(parsed)).toBeNull();
  });

  it('toggles ids in a stable order', () => {
    const added = toggleSeriesId(filters(), 'categoryId', CATEGORY);
    expect(added.ids.categoryId).toEqual([CATEGORY]);
    expect(
      toggleSeriesId(added, 'categoryId', CATEGORY).ids.categoryId,
    ).toEqual([]);
  });
});

describe('period and bucket cap', () => {
  it('defaults to the last twelve months, current month included', () => {
    expect(defaultPeriod('2026-12-08')).toEqual({
      from: '2026-01-01',
      to: '2027-01-01',
    });
    expect(defaultPeriod('2026-03-15')).toEqual({
      from: '2025-04-01',
      to: '2026-04-01',
    });
  });

  it('counts buckets as the API does, including clipped edges', () => {
    expect(bucketCount('month', '2025-01-01', '2028-01-01')).toBe(36);
    expect(bucketCount('month', '2025-01-15', '2025-02-02')).toBe(2);
    expect(bucketCount('month', '2025-01-01', '2028-01-02')).toBe(37);
    expect(bucketCount('year', '2005-01-01', '2025-01-01')).toBe(20);
    expect(bucketCount('year', '2004-12-31', '2025-01-01')).toBe(21);
  });

  it('explains a period above the cap and accepts the cap itself', () => {
    expect(
      seriesValidation(filters({ from: '2025-01-01', to: '2028-01-01' })),
    ).toBeNull();
    expect(
      seriesValidation(filters({ from: '2025-01-01', to: '2028-01-02' })),
    ).toBe(
      'O período tem 37 meses. Escolha no máximo 36 meses ou use a visão anual.',
    );
    expect(
      seriesValidation(
        filters({ granularity: 'year', from: '2004-12-31', to: '2025-01-01' }),
      ),
    ).toBe('O período tem 21 anos. Escolha no máximo 20 anos.');
    expect(seriesValidation(filters({ from: null, to: null }))).toBeNull();
  });

  it('turns an inclusive end into the half-open period', () => {
    expect(inclusivePeriod('2025-01-01', '2025-12-31')).toEqual({
      from: '2025-01-01',
      to: '2026-01-01',
    });
    expect(inclusivePeriod('2025-01-02', '2025-01-01')).toBeNull();
    expect(inclusivePeriod('', '2025-01-01')).toBeNull();
  });
});

describe('formatting from exact strings', () => {
  it('formats money in pt-BR without converting to a float', () => {
    expect(formatMoney('-1400.00', BRL)).toBe('-1.400,00 BRL');
    expect(formatMoney('12345678901234567.89', BRL)).toBe(
      '12.345.678.901.234.567,89 BRL',
    );
  });

  it('labels months and years, and clipped buckets with their dates', () => {
    expect(shortPeriodLabel('2025-03')).toBe('mar/25');
    expect(shortPeriodLabel('2025')).toBe('2025');
    expect(periodLabel(bucket())).toBe('março de 2025');
    expect(
      periodLabel({ period: '2025', from: '2025-01-01', to: '2026-01-01' }),
    ).toBe('2025');
    expect(
      periodLabel({ period: '2025', from: '2025-03-01', to: '2026-01-01' }),
    ).toBe('2025 (01/03/2025 a 31/12/2025)');
    expect(
      periodLabel({ period: '2025-03', from: '2025-03-10', to: '2025-04-01' }),
    ).toBe('março de 2025 (10/03/2025 a 31/03/2025)');
  });

  it('never shows a value for an unavailable position', () => {
    expect(
      positionText(
        bucket({ investmentPosition: null, positionUnavailable: true }),
        BRL,
      ),
    ).toBe('posição histórica indisponível');
    expect(positionText(bucket({ investmentPosition: '10.50' }), BRL)).toBe(
      '10,50 BRL',
    );
  });

  it('adds decimal strings exactly on bigint units', () => {
    expect(toUnits('-0.05', 2)).toBe(-5n);
    expect(fromUnits(-5n, 2)).toBe('-0.05');
    expect(fromUnits(0n, 0)).toBe('0');
    expect(sumDecimals(['0.10', '0.20', '9007199254740993.01'], 2)).toBe(
      '9007199254740993.31',
    );
    expect(() => toUnits('1.234', 2)).toThrow();
  });

  it('summarizes the chart for assistive technology', () => {
    const currency: SeriesCurrency = {
      ...BRL,
      buckets: [
        bucket({ income: '100.00', expense: '1580.00', balance: '-1480.00' }),
        bucket({
          period: '2025-04',
          from: '2025-04-01',
          to: '2025-05-01',
          expense: '1500.00',
          balance: '-2980.00',
          investmentPosition: null,
          positionUnavailable: true,
          positionMissingCount: 1,
        }),
      ],
    };

    expect(chartSummary(currency, 'month')).toBe(
      'Gráfico mensal em BRL, de março de 2025 a abril de 2025, com 2 períodos. Barras de receitas somam 100,00 BRL e barras de gastos somam 3.080,00 BRL. Linha tracejada de saldo termina em -2.980,00 BRL. Pontos de posição investida: a última é posição histórica indisponível. Em 1 período a posição histórica está indisponível. Os valores de cada período estão na tabela a seguir.',
    );
  });
});

describe('response guard', () => {
  const view = {
    granularity: 'month',
    from: '2025-03-01',
    to: '2025-04-01',
    series: [{ ...BRL, buckets: [bucket()] }],
  };

  it('accepts the API shape, including an empty series', () => {
    expect(isWealthSeries(view)).toBe(true);
    expect(isWealthSeries({ ...view, series: [] })).toBe(true);
  });

  it.each([
    ['a numeric amount', { income: 10 }],
    ['a position with the unavailable flag', { positionUnavailable: true }],
    ['a null position without the flag', { investmentPosition: null }],
    ['a malformed period', { period: '2025-3' }],
  ])('refuses %s', (_, overrides) => {
    expect(
      isWealthSeries({
        ...view,
        series: [{ ...BRL, buckets: [{ ...bucket(), ...overrides }] }],
      }),
    ).toBe(false);
  });
});

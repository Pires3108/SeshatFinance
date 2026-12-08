import { describe, expect, it } from 'vitest';

import {
  axisRatio,
  axisScale,
  chartLayout,
  CHART,
  niceStep,
  PLOT_BOTTOM,
} from './series-chart-layout';
import type { SeriesBucket } from './wealth-series';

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

describe('axis scale on exact units', () => {
  it('picks the smallest 1, 2 or 5 step', () => {
    expect(niceStep(1n)).toBe(1n);
    expect(niceStep(3n)).toBe(5n);
    expect(niceStep(4250n)).toBe(5000n);
    expect(niceStep(10001n)).toBe(20000n);
  });

  it('covers negative and positive values with zero and exact ticks', () => {
    const axis = axisScale(['150.00', '80.00', '-20.00'], 2);

    expect(axis.ticks).toEqual(['-50.00', '0.00', '50.00', '100.00', '150.00']);
    expect(axisRatio('-50.00', axis)).toBe(0);
    expect(axisRatio('150.00', axis)).toBe(1);
    expect(axisRatio('0.00', axis)).toBe(0.25);
  });

  it('keeps an all-zero series on a one-unit axis', () => {
    expect(axisScale(['0.00', '0.00'], 2).ticks).toEqual([
      '0.00',
      '0.50',
      '1.00',
    ]);
  });

  it('keeps large values exact beyond the float range of integers', () => {
    const axis = axisScale(['90071992547409930.01'], 2);

    expect(axis.ticks.at(-1)).toBe('100000000000000000.00');
    expect(axis.ticks.every((tick) => /^\d+\.00$/u.test(tick))).toBe(true);
  });
});

describe('chart layout', () => {
  const layout = chartLayout({
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    buckets: [
      bucket({ income: '100.00', expense: '50.00', balance: '50.00' }),
      bucket({
        period: '2025-04',
        from: '2025-04-01',
        to: '2025-05-01',
        balance: '50.00',
        investmentPosition: null,
        positionUnavailable: true,
        positionMissingCount: 1,
      }),
    ],
  });

  it('labels ticks from exact strings in pt-BR', () => {
    expect(layout.ticks.map((tick) => tick.label)).toEqual([
      '0,00 BRL',
      '50,00 BRL',
      '100,00 BRL',
    ]);
    expect(layout.xLabels.map((label) => label.label)).toEqual([
      'mar/25',
      'abr/25',
    ]);
  });

  it('draws bars from zero and a balance point per bucket', () => {
    expect(layout.zeroY).toBe(PLOT_BOTTOM);
    expect(layout.income[0]?.y).toBe(CHART.top);
    expect(layout.income[0]?.height).toBe(PLOT_BOTTOM - CHART.top);
    expect(layout.expense[1]?.height).toBe(0);
    expect(layout.balance).toHaveLength(2);
  });

  it('leaves a gap and a marker where the position is unavailable', () => {
    expect(layout.position).toHaveLength(1);
    expect(layout.unavailable).toEqual([
      { x: layout.balance[1]?.x, y: PLOT_BOTTOM - 8 },
    ]);
  });
});

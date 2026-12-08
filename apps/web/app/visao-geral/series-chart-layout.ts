import {
  commonScale,
  formatMoney,
  fromUnits,
  shortPeriodLabel,
  toUnits,
  type SeriesCurrency,
} from './wealth-series';

/**
 * Geometry of the series chart (RNF-043). Values stay exact decimal strings:
 * the axis bounds and ticks are computed on bigint units and every label is
 * formatted from an exact string. Only pixel positions use floating point.
 */
export type AxisScale = Readonly<{
  /** Scale (decimal places) of the units below. */
  scale: number;
  min: bigint;
  max: bigint;
  step: bigint;
  /** Exact decimal strings of each tick, bottom to top. */
  ticks: readonly string[];
}>;

const TICK_INTERVALS = 4n;

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return -floorDiv(-a, b);
}

/** Smallest 1, 2 or 5 × 10^k (in units) not below `raw`. */
export function niceStep(raw: bigint): bigint {
  if (raw <= 1n) return 1n;
  let power = 1n;
  for (;;) {
    for (const factor of [1n, 2n, 5n]) {
      const step = factor * power;
      if (step >= raw) return step;
    }
    power *= 10n;
  }
}

/**
 * A zero-based axis covering every value: bounds are whole multiples of a
 * 1/2/5 step, with about four intervals.
 */
export function axisScale(
  values: readonly string[],
  currencyScale: number,
): AxisScale {
  const scale = commonScale(values, currencyScale);
  const units = values.map((value) => toUnits(value, scale));
  let low = units.reduce((a, b) => (b < a ? b : a), 0n);
  let high = units.reduce((a, b) => (b > a ? b : a), 0n);
  if (low === high) high = low + 10n ** BigInt(scale);
  const step = niceStep(ceilDiv(high - low, TICK_INTERVALS));
  low = floorDiv(low, step) * step;
  high = ceilDiv(high, step) * step;
  const ticks: string[] = [];
  for (let tick = low; tick <= high; tick += step)
    ticks.push(fromUnits(tick, scale));
  return { scale, min: low, max: high, step, ticks };
}

/** Position in `[0, 1]` of an exact value on the axis (geometry only). */
export function axisRatio(value: string, axis: AxisScale): number {
  const span = axis.max - axis.min;
  if (span === 0n) return 0;
  return Number(toUnits(value, axis.scale) - axis.min) / Number(span);
}

export const CHART = {
  width: 720,
  height: 320,
  left: 128,
  right: 16,
  top: 16,
  bottom: 44,
} as const;

const plotWidth = CHART.width - CHART.left - CHART.right;
const plotHeight = CHART.height - CHART.top - CHART.bottom;
export const PLOT_BOTTOM = CHART.top + plotHeight;

export type Bar = Readonly<{
  x: number;
  y: number;
  width: number;
  height: number;
}>;
export type Point = Readonly<{ x: number; y: number }>;
export type ChartLayout = Readonly<{
  ticks: readonly Readonly<{ y: number; label: string }>[];
  zeroY: number;
  xLabels: readonly Readonly<{ x: number; label: string }>[];
  income: readonly Bar[];
  expense: readonly Bar[];
  balance: readonly Point[];
  position: readonly Point[];
  unavailable: readonly Point[];
}>;

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Everything the SVG draws, computed from the exact series. */
export function chartLayout(currency: SeriesCurrency): ChartLayout {
  const { buckets } = currency;
  const axis = axisScale(
    buckets.flatMap((bucket) => [
      bucket.income,
      bucket.expense,
      bucket.balance,
      ...(bucket.investmentPosition === null
        ? []
        : [bucket.investmentPosition]),
    ]),
    currency.currencyMinorUnitScale,
  );
  const y = (value: string): number =>
    round(CHART.top + plotHeight * (1 - axisRatio(value, axis)));
  const zero = fromUnits(0n, axis.scale);
  const zeroY = y(zero);
  const band = buckets.length === 0 ? plotWidth : plotWidth / buckets.length;
  const barWidth = round(Math.min(24, band * 0.36));
  const center = (index: number): number =>
    round(CHART.left + band * index + band / 2);
  const bar = (index: number, value: string, offset: number): Bar => {
    const top = y(value);
    return {
      x: round(center(index) + offset),
      y: Math.min(top, zeroY),
      width: barWidth,
      height: round(Math.abs(zeroY - top)),
    };
  };
  const every = Math.max(1, Math.ceil(buckets.length / 12));
  return {
    ticks: axis.ticks.map((tick) => ({
      y: y(tick),
      label: formatMoney(tick, currency),
    })),
    zeroY,
    xLabels: buckets.flatMap((bucket, index) =>
      index % every === 0
        ? [{ x: center(index), label: shortPeriodLabel(bucket.period) }]
        : [],
    ),
    income: buckets.map((bucket, index) =>
      bar(index, bucket.income, -barWidth),
    ),
    expense: buckets.map((bucket, index) => bar(index, bucket.expense, 0)),
    balance: buckets.map((bucket, index) => ({
      x: center(index),
      y: y(bucket.balance),
    })),
    position: buckets.flatMap((bucket, index) =>
      bucket.positionUnavailable || bucket.investmentPosition === null
        ? []
        : [{ x: center(index), y: y(bucket.investmentPosition) }],
    ),
    unavailable: buckets.flatMap((bucket, index) =>
      bucket.positionUnavailable || bucket.investmentPosition === null
        ? [{ x: center(index), y: PLOT_BOTTOM - 8 }]
        : [],
    ),
  };
}

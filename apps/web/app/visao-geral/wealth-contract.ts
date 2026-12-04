import type { paths } from '@seshat/contracts';

export type WealthOverviewView =
  paths['/api/v1/wealth-overview']['get']['responses'][200]['content']['application/json'];

export type WealthMetrics = WealthOverviewView['metrics'];
export type WealthMetric = WealthMetrics[keyof WealthMetrics];
type WealthQuote = WealthMetric['quotes'][number];
type NativeTotal = WealthMetric['nativeTotals'][number];

export const metricKeys = [
  'available',
  'saved',
  'invested',
  'debts',
  'netWorth',
] as const satisfies readonly (keyof WealthMetrics)[];

const decimal = /^-?\d+(?:\.\d+)?$/u;
const currencyCode = /^[A-Z]{3}$/u;
const instant =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInstant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    instant.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isQuote(value: unknown): value is WealthQuote {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.rate === 'string' &&
    decimal.test(value.rate) &&
    typeof value.inverted === 'boolean' &&
    typeof value.source === 'string' &&
    typeof value.sourceCurrencyCode === 'string' &&
    currencyCode.test(value.sourceCurrencyCode) &&
    typeof value.targetCurrencyCode === 'string' &&
    currencyCode.test(value.targetCurrencyCode) &&
    isInstant(value.effectiveAt)
  );
}

function isNativeTotal(value: unknown): value is NativeTotal {
  return (
    isRecord(value) &&
    typeof value.amount === 'string' &&
    decimal.test(value.amount) &&
    typeof value.currencyCode === 'string' &&
    currencyCode.test(value.currencyCode) &&
    isCount(value.currencyMinorUnitScale) &&
    value.currencyMinorUnitScale <= 18 &&
    (value.conversionStatus === 'available'
      ? typeof value.quoteId === 'string'
      : (value.conversionStatus === 'same-currency' ||
          value.conversionStatus === 'unavailable') &&
        value.quoteId === null)
  );
}

function isMetric(value: unknown): value is WealthMetric {
  return (
    isRecord(value) &&
    value.currencyCode === 'BRL' &&
    isInstant(value.asOf) &&
    isCount(value.missingQuoteCount) &&
    isCount(value.missingValuationCount) &&
    Array.isArray(value.nativeTotals) &&
    value.nativeTotals.every(isNativeTotal) &&
    Array.isArray(value.quotes) &&
    value.quotes.every(isQuote) &&
    (value.coverage === 'unavailable'
      ? value.amount === null
      : (value.coverage === 'complete' || value.coverage === 'partial') &&
        typeof value.amount === 'string' &&
        decimal.test(value.amount))
  );
}

export function isWealthOverview(value: unknown): value is WealthOverviewView {
  if (
    !isRecord(value) ||
    typeof value.empty !== 'boolean' ||
    !isRecord(value.metrics)
  ) {
    return false;
  }
  const { metrics } = value;
  return metricKeys.every((key) => isMetric(metrics[key]));
}

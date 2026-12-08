import type { paths } from '@seshat/contracts';

import {
  addDays,
  civilToday,
  formatAmount,
  formatCivilDate,
  isCivilDate,
  isUuid,
  MAX_IDS,
  monthPeriod,
  shiftMonth,
} from '../movimentacoes/journal-filters';

/**
 * Monthly and yearly series (US-067 / RF-066, RNF-043, ADR-050). The page URL carries
 * only the granularity, civil dates and ids: never amounts or names.
 */
export type WealthSeriesView =
  paths['/api/v1/wealth/series']['get']['responses'][200]['content']['application/json'];
export type SeriesCurrency = WealthSeriesView['series'][number];
export type SeriesBucket = SeriesCurrency['buckets'][number];
export type Granularity = WealthSeriesView['granularity'];

export const SERIES_ID_FILTERS = ['accountId', 'categoryId'] as const;
export type SeriesIdFilter = (typeof SERIES_ID_FILTERS)[number];

export type SeriesFilters = Readonly<{
  granularity: Granularity;
  /** Half-open civil period `[from, to)`; null until the default is known. */
  from: string | null;
  to: string | null;
  ids: Readonly<Record<SeriesIdFilter, readonly string[]>>;
}>;

/** Most buckets one read may return; the API refuses more with 400. */
export const MAX_BUCKETS: Readonly<Record<Granularity, number>> = {
  month: 36,
  year: 20,
};

/**
 * Year bounds of the API's `parsePeriod`: `from` from year 2 and the exclusive
 * `to` up to year 9998, so a day of margin stays in the calendar.
 */
export const MIN_FROM_YEAR = 2;
export const MAX_TO_YEAR = 9998;

export const PERIOD_INVALID =
  'Informe datas válidas, com a data final igual ou posterior à inicial.';
export const PERIOD_OUT_OF_RANGE =
  'Escolha datas entre 01/01/0002 e 30/12/9998.';

export const granularityLabels: Readonly<Record<Granularity, string>> = {
  month: 'Mensal',
  year: 'Anual',
};

type Query =
  | URLSearchParams
  | Readonly<Record<string, string | readonly string[] | undefined>>;

function all(query: Query, key: string): readonly string[] {
  if (query instanceof URLSearchParams) return query.getAll(key);
  const value = query[key];
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : value;
}

function one(query: Query, key: string): string | null {
  const values = all(query, key);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/**
 * Filters from the page URL. Unknown keys and malformed values are ignored;
 * a period above the bucket cap or outside the API's year bounds is kept so
 * the page can explain it.
 */
export function parseSeriesFilters(query: Query): SeriesFilters {
  const granularity = one(query, 'granularity') === 'year' ? 'year' : 'month';
  const from = one(query, 'from');
  const to = one(query, 'to');
  const period =
    from !== null &&
    to !== null &&
    isCivilDate(from) &&
    isCivilDate(to) &&
    from < to
      ? { from, to }
      : { from: null, to: null };
  const ids = (key: SeriesIdFilter): readonly string[] =>
    [
      ...new Set(
        all(query, key)
          .filter(isUuid)
          .map((id) => id.toLowerCase()),
      ),
    ]
      .sort()
      .slice(0, MAX_IDS);
  return {
    granularity,
    ...period,
    ids: { accountId: ids('accountId'), categoryId: ids('categoryId') },
  };
}

/** The query of both the page URL and the web route; null without a period. */
export function seriesQuery(filters: SeriesFilters): string | null {
  if (filters.from === null || filters.to === null) return null;
  const params = new URLSearchParams({
    granularity: filters.granularity,
    from: filters.from,
    to: filters.to,
  });
  for (const key of SERIES_ID_FILTERS)
    for (const id of filters.ids[key]) params.append(key, id);
  return params.toString();
}

export function toggleSeriesId(
  filters: SeriesFilters,
  key: SeriesIdFilter,
  id: string,
): SeriesFilters {
  const current = filters.ids[key];
  const next = current.includes(id)
    ? current.filter((value) => value !== id)
    : [...current, id].sort().slice(0, MAX_IDS);
  return { ...filters, ids: { ...filters.ids, [key]: next } };
}

/** The last twelve months, current month included, ending on `today`'s month. */
export function defaultPeriod(
  today: string,
): Readonly<{ from: string; to: string }> | null {
  const month = today.slice(0, 7);
  const current = monthPeriod(month);
  let start = month;
  for (let step = 0; step < 11; step += 1) start = shiftMonth(start, -1);
  const first = monthPeriod(start);
  if (current === null || first === null) return null;
  return { from: first.from, to: current.to };
}

/** Default period in a time zone, falling back to the browser's own. */
export function defaultPeriodIn(
  timeZone: string | null,
  now: Date = new Date(),
): Readonly<{ from: string; to: string }> | null {
  try {
    return defaultPeriod(civilToday(timeZone ?? browserZone(), now));
  } catch {
    return defaultPeriod(civilToday(browserZone(), now));
  }
}

function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Buckets of `[from, to)` exactly as the API counts them (ADR-050). */
export function bucketCount(
  granularity: Granularity,
  from: string,
  to: string,
): number {
  const last = addDays(to, -1);
  const fromYear = Number(from.slice(0, 4));
  const lastYear = Number(last.slice(0, 4));
  if (granularity === 'year') return lastYear - fromYear + 1;
  return (
    (lastYear - fromYear) * 12 +
    Number(last.slice(5, 7)) -
    Number(from.slice(5, 7)) +
    1
  );
}

/** A pt-BR message when the period cannot be requested; null when valid. */
export function seriesValidation(filters: SeriesFilters): string | null {
  if (filters.from === null || filters.to === null) return null;
  if (
    !isCivilDate(filters.from) ||
    !isCivilDate(filters.to) ||
    filters.from >= filters.to
  )
    return PERIOD_INVALID;
  if (
    Number(filters.from.slice(0, 4)) < MIN_FROM_YEAR ||
    Number(filters.to.slice(0, 4)) > MAX_TO_YEAR
  )
    return PERIOD_OUT_OF_RANGE;
  const count = bucketCount(filters.granularity, filters.from, filters.to);
  const cap = MAX_BUCKETS[filters.granularity];
  if (count > cap)
    return filters.granularity === 'month'
      ? `O período tem ${String(count)} meses. Escolha no máximo ${String(cap)} meses ou use a visão anual.`
      : `O período tem ${String(count)} anos. Escolha no máximo ${String(cap)} anos.`;
  return null;
}

/** `[from, inclusive end]` typed by the person, as a half-open period. */
export function inclusivePeriod(
  from: string,
  inclusiveTo: string,
): Readonly<{ from: string; to: string }> | null {
  if (!isCivilDate(from) || !isCivilDate(inclusiveTo) || inclusiveTo < from)
    return null;
  return { from, to: addDays(inclusiveTo, 1) };
}

/* Presentation. */

const SHORT_MONTHS = [
  'jan',
  'fev',
  'mar',
  'abr',
  'mai',
  'jun',
  'jul',
  'ago',
  'set',
  'out',
  'nov',
  'dez',
] as const;

const LONG_MONTHS = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
] as const;

/** Axis label: `mar/25` for a month, `2025` for a year. */
export function shortPeriodLabel(period: string): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(period);
  if (match === null) return period;
  const month = SHORT_MONTHS[Number(match[2]) - 1] ?? '';
  return `${month}/${(match[1] ?? '').slice(2)}`;
}

/** Table label: `março de 2025`, or `2025`; clipped buckets show their dates. */
export function periodLabel(
  bucket: Pick<SeriesBucket, 'period' | 'from' | 'to'>,
): string {
  const match = /^(\d{4})-(\d{2})$/u.exec(bucket.period);
  const name =
    match === null
      ? bucket.period
      : `${LONG_MONTHS[Number(match[2]) - 1] ?? ''} de ${match[1] ?? ''}`;
  const full =
    match === null
      ? bucket.from === `${bucket.period}-01-01` &&
        bucket.to ===
          `${String(Number(bucket.period) + 1).padStart(4, '0')}-01-01`
      : monthPeriod(bucket.period)?.from === bucket.from &&
        monthPeriod(bucket.period)?.to === bucket.to;
  return full
    ? name
    : `${name} (${formatCivilDate(bucket.from)} a ${formatCivilDate(addDays(bucket.to, -1))})`;
}

export const POSITION_UNAVAILABLE = 'posição histórica indisponível';

export function formatMoney(
  value: string,
  currency: Pick<SeriesCurrency, 'currencyCode' | 'currencyMinorUnitScale'>,
): string {
  return formatAmount(
    value,
    currency.currencyCode,
    currency.currencyMinorUnitScale,
  );
}

/** The position cell: the exact amount, or the unavailability notice. */
export function positionText(
  bucket: Pick<SeriesBucket, 'investmentPosition' | 'positionUnavailable'>,
  currency: Pick<SeriesCurrency, 'currencyCode' | 'currencyMinorUnitScale'>,
): string {
  return bucket.positionUnavailable || bucket.investmentPosition === null
    ? POSITION_UNAVAILABLE
    : formatMoney(bucket.investmentPosition, currency);
}

/* Exact decimal arithmetic on strings (bigint minor units). */

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/u;

function fractionLength(value: string): number {
  return DECIMAL.exec(value)?.[3]?.length ?? 0;
}

/** A decimal string as an integer count of `10^-scale` units, exactly. */
export function toUnits(value: string, scale: number): bigint {
  const match = DECIMAL.exec(value);
  if (match === null) throw new Error('Invalid decimal.');
  const [, sign, whole = '0', fraction = ''] = match;
  if (fraction.length > scale) throw new Error('Decimal exceeds scale.');
  const units = BigInt(`${whole}${fraction.padEnd(scale, '0')}`);
  return sign === '-' ? -units : units;
}

/** The decimal string of `units` at `scale`, exactly. */
export function fromUnits(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units)
    .toString()
    .padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale);
  return `${negative ? '-' : ''}${whole}${scale > 0 ? `.${fraction}` : ''}`;
}

/** The scale able to hold every value exactly (at least the currency's). */
export function commonScale(
  values: readonly string[],
  currencyScale: number,
): number {
  return values.reduce(
    (scale, value) => Math.max(scale, fractionLength(value)),
    currencyScale,
  );
}

/** Exact sum of decimal strings, returned at `scale`. */
export function sumDecimals(values: readonly string[], scale: number): string {
  const sum = values.reduce((acc, value) => acc + toUnits(value, scale), 0n);
  return fromUnits(sum, scale);
}

type CurrencyKey = Pick<
  SeriesCurrency,
  'currencyCode' | 'currencyMinorUnitScale'
>;

/**
 * One label per currency series, in order: the plain code, or the code and its
 * scale when the same code comes with more than one scale (`BRL (4 casas)`).
 */
export function currencyLabels(
  series: readonly CurrencyKey[],
): readonly string[] {
  const counts = new Map<string, number>();
  for (const { currencyCode } of series)
    counts.set(currencyCode, (counts.get(currencyCode) ?? 0) + 1);
  return series.map(({ currencyCode, currencyMinorUnitScale }) =>
    (counts.get(currencyCode) ?? 0) > 1
      ? `${currencyCode} (${String(currencyMinorUnitScale)} ${currencyMinorUnitScale === 1 ? 'casa' : 'casas'})`
      : currencyCode,
  );
}

/** A ready result only for the query it answered; null means still loading. */
export function currentView(
  ready: Readonly<{ query: string; view: WealthSeriesView }> | null,
  query: string | null,
): WealthSeriesView | null {
  return ready !== null && query !== null && ready.query === query
    ? ready.view
    : null;
}

/** Text summary of what the chart shows, for its `aria-label` (RNF-043). */
export function chartSummary(
  currency: SeriesCurrency,
  granularity: Granularity,
  label: string = currency.currencyCode,
): string {
  const { buckets } = currency;
  const first = buckets[0];
  const last = buckets.at(-1);
  if (first === undefined || last === undefined)
    return `Gráfico ${granularity === 'month' ? 'mensal' : 'anual'} em ${label} sem períodos.`;
  const scale = commonScale(
    buckets.flatMap((bucket) => [bucket.income, bucket.expense]),
    currency.currencyMinorUnitScale,
  );
  const income = formatMoney(
    sumDecimals(
      buckets.map((bucket) => bucket.income),
      scale,
    ),
    currency,
  );
  const expense = formatMoney(
    sumDecimals(
      buckets.map((bucket) => bucket.expense),
      scale,
    ),
    currency,
  );
  const unavailable = buckets.filter(
    (bucket) => bucket.positionUnavailable,
  ).length;
  const periods =
    buckets.length === 1 ? '1 período' : `${String(buckets.length)} períodos`;
  const parts = [
    `Gráfico ${granularity === 'month' ? 'mensal' : 'anual'} em ${label}, de ${periodLabel(first)} a ${periodLabel(last)}, com ${periods}.`,
    `Barras de receitas somam ${income} e barras de gastos somam ${expense}.`,
    `Linha tracejada de saldo termina em ${formatMoney(last.balance, currency)}.`,
    `Pontos de posição investida: a última é ${positionText(last, currency)}.`,
  ];
  if (unavailable > 0)
    parts.push(
      unavailable === 1
        ? 'Em 1 período a posição histórica está indisponível.'
        : `Em ${String(unavailable)} períodos a posição histórica está indisponível.`,
    );
  return parts.join(' ');
}

/* Response guard. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value);
}

function isBucket(value: unknown): value is SeriesBucket {
  return (
    isRecord(value) &&
    typeof value.period === 'string' &&
    /^\d{4}(?:-\d{2})?$/u.test(value.period) &&
    typeof value.from === 'string' &&
    isCivilDate(value.from) &&
    typeof value.to === 'string' &&
    isCivilDate(value.to) &&
    isDecimal(value.income) &&
    isDecimal(value.expense) &&
    isDecimal(value.net) &&
    isDecimal(value.balance) &&
    isDecimal(value.investmentContributions) &&
    isDecimal(value.investmentRedemptions) &&
    isDecimal(value.investmentNetFlow) &&
    typeof value.positionUnavailable === 'boolean' &&
    (value.positionUnavailable
      ? value.investmentPosition === null
      : isDecimal(value.investmentPosition)) &&
    typeof value.positionMissingCount === 'number' &&
    Number.isSafeInteger(value.positionMissingCount) &&
    value.positionMissingCount >= 0
  );
}

function isCurrencySeries(value: unknown): value is SeriesCurrency {
  return (
    isRecord(value) &&
    typeof value.currencyCode === 'string' &&
    /^[A-Z]{3}$/u.test(value.currencyCode) &&
    typeof value.currencyMinorUnitScale === 'number' &&
    Number.isInteger(value.currencyMinorUnitScale) &&
    value.currencyMinorUnitScale >= 0 &&
    value.currencyMinorUnitScale <= 18 &&
    Array.isArray(value.buckets) &&
    value.buckets.every(isBucket)
  );
}

export function isWealthSeries(value: unknown): value is WealthSeriesView {
  return (
    isRecord(value) &&
    (value.granularity === 'month' || value.granularity === 'year') &&
    typeof value.from === 'string' &&
    isCivilDate(value.from) &&
    typeof value.to === 'string' &&
    isCivilDate(value.to) &&
    Array.isArray(value.series) &&
    value.series.every(isCurrencySeries)
  );
}

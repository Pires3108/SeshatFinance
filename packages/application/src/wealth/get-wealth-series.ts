import { CivilDate, Money, type Currency } from '@seshat/domain';

import { MAX_JOURNAL_FILTER_IDS } from '../transactions/list-transaction-journal.js';

/**
 * US-067 / RF-066 / CA-018 / RNF-043 / ADR-050: balance, income, expense and
 * investments of the owner per month or per year, as plain tabular data. One
 * series per currency; currencies are never converted nor summed together.
 */
export const wealthSeriesGranularities = ['month', 'year'] as const;
export type WealthSeriesGranularity =
  (typeof wealthSeriesGranularities)[number];

/** Most buckets a single read may return (36 months or 20 years). */
export const MAX_WEALTH_SERIES_BUCKETS: Readonly<
  Record<WealthSeriesGranularity, number>
> = { month: 36, year: 20 };

/**
 * One bucket of the period: its key (`YYYY-MM` or `YYYY`) and its civil
 * range `[from, to)`, clipped to the requested period.
 */
export type WealthSeriesBucketRange = Readonly<{
  key: string;
  from: CivilDate;
  to: CivilDate;
}>;

export type WealthSeriesQuery = Readonly<{
  ownerId: string;
  granularity: WealthSeriesGranularity;
  from: CivilDate;
  to: CivilDate;
  /** Limits income, expense and balance; not investments. */
  accountIds?: readonly string[] | undefined;
  /** Limits income and expense only. */
  categoryIds?: readonly string[] | undefined;
}>;

/** Journal inflow and outflow of one bucket in one currency. */
export type WealthSeriesFlow = Readonly<{
  bucketKey: string;
  income: Money;
  expense: Money;
}>;

/** Net balance effect of the bucket's transactions in one currency. */
export type WealthSeriesBalanceChange = Readonly<{
  bucketKey: string;
  net: Money;
}>;

export type WealthSeriesInvestmentEvent = Readonly<{
  kind: 'contribution' | 'redemption' | 'income';
  amount: Money;
  occurredOn: CivilDate;
  /** Income kept in the investment (no destination account). */
  reinvested: boolean;
}>;

export type WealthSeriesInvestment = Readonly<{
  id: string;
  currency: Currency;
  startDate: CivilDate;
  /** The declared current value (ADR-044); only the latest one exists. */
  valuation: Readonly<{ amount: Money; referenceDate: CivilDate }> | null;
  /** Active events dated before the end of the period. */
  events: readonly WealthSeriesInvestmentEvent[];
}>;

export type WealthSeriesRead = Readonly<{
  flows: readonly WealthSeriesFlow[];
  /** Book balance per currency just before `from`. */
  openingBalances: readonly Money[];
  balanceChanges: readonly WealthSeriesBalanceChange[];
  investments: readonly WealthSeriesInvestment[];
}>;

export interface WealthSeriesReader {
  /**
   * Reads every fact of the series from one REPEATABLE READ snapshot. Every
   * predicate is scoped to the owner, so ids of other owners match nothing.
   */
  readSeries(query: WealthSeriesQuery): Promise<WealthSeriesRead>;
}

export type GetWealthSeriesCommand = Readonly<{
  actorId: string;
  granularity: string;
  from: string;
  to: string;
  accountIds?: readonly string[] | undefined;
  categoryIds?: readonly string[] | undefined;
}>;

export type WealthSeriesPoint = Readonly<{
  key: string;
  from: CivilDate;
  to: CivilDate;
  income: Money;
  expense: Money;
  net: Money;
  /** Book balance after every entry dated before `to`. */
  balance: Money;
  investmentContributions: Money;
  investmentRedemptions: Money;
  investmentNetFlow: Money;
  /** Null when an investment has no valuation at or before the bucket end. */
  investmentPosition: Money | null;
  positionUnavailable: boolean;
  positionMissingCount: number;
}>;

export type WealthSeries = Readonly<{
  currency: Currency;
  points: readonly WealthSeriesPoint[];
}>;

export type WealthSeriesResult = Readonly<{
  granularity: WealthSeriesGranularity;
  from: CivilDate;
  to: CivilDate;
  series: readonly WealthSeries[];
}>;

export class InvalidWealthSeriesQueryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidWealthSeriesQueryError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class GetWealthSeriesUseCase {
  public constructor(private readonly reader: WealthSeriesReader) {}

  public async execute(
    command: GetWealthSeriesCommand,
  ): Promise<WealthSeriesResult> {
    const granularity = parseGranularity(command.granularity);
    const { from, to } = parsePeriod(command.from, command.to);
    const buckets = wealthSeriesBuckets(granularity, from, to);
    const read = await this.reader.readSeries({
      accountIds: ids(command.accountIds),
      categoryIds: ids(command.categoryIds),
      from,
      granularity,
      ownerId: command.actorId,
      to,
    });
    return { from, granularity, series: buildSeries(buckets, read), to };
  }
}

/**
 * The buckets of `[from, to)`, in order and without gaps. The first and the
 * last are clipped to the period. Rejects a period with too many buckets.
 */
export function wealthSeriesBuckets(
  granularity: WealthSeriesGranularity,
  from: CivilDate,
  to: CivilDate,
): readonly WealthSeriesBucketRange[] {
  const last = to.addDays(-1);
  const count =
    granularity === 'year'
      ? last.year - from.year + 1
      : (last.year - from.year) * 12 + last.month - from.month + 1;
  if (count > MAX_WEALTH_SERIES_BUCKETS[granularity])
    throw new InvalidWealthSeriesQueryError(
      `The period exceeds ${String(MAX_WEALTH_SERIES_BUCKETS[granularity])} buckets.`,
    );
  const buckets: WealthSeriesBucketRange[] = [];
  let start = from;
  while (start.compare(to) < 0) {
    const next =
      granularity === 'year'
        ? CivilDate.of(start.year + 1, 1, 1)
        : start.month === 12
          ? CivilDate.of(start.year + 1, 1, 1)
          : CivilDate.of(start.year, start.month + 1, 1);
    const end = next.compare(to) < 0 ? next : to;
    buckets.push({ from: start, key: bucketKey(granularity, start), to: end });
    start = end;
  }
  return buckets;
}

export function bucketKey(
  granularity: WealthSeriesGranularity,
  date: CivilDate,
): string {
  const year = String(date.year).padStart(4, '0');
  return granularity === 'year'
    ? year
    : `${year}-${String(date.month).padStart(2, '0')}`;
}

function parseGranularity(value: string): WealthSeriesGranularity {
  const found = wealthSeriesGranularities.find((item) => item === value);
  if (found === undefined)
    throw new InvalidWealthSeriesQueryError('Unknown granularity.');
  return found;
}

function parsePeriod(
  rawFrom: string,
  rawTo: string,
): Readonly<{ from: CivilDate; to: CivilDate }> {
  let from: CivilDate;
  let to: CivilDate;
  try {
    from = CivilDate.parse(rawFrom);
    to = CivilDate.parse(rawTo);
  } catch {
    throw new InvalidWealthSeriesQueryError('Invalid period.');
  }
  // Same bounds as the journal: a day of margin must stay in the calendar.
  if (from.compare(to) >= 0 || from.year < 2 || to.year > 9998)
    throw new InvalidWealthSeriesQueryError('Invalid period.');
  return { from, to };
}

/** Deduplicated, lower-case ids; an empty selection means no filter. */
function ids(
  values: readonly string[] | undefined,
): readonly string[] | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const unique = [...new Set(values.map((value) => value.toLowerCase()))];
  if (
    unique.length > MAX_JOURNAL_FILTER_IDS ||
    unique.some((value) => !UUID.test(value))
  )
    throw new InvalidWealthSeriesQueryError('Invalid filter ids.');
  return unique.sort();
}

function currencyKey(currency: Currency): string {
  return `${currency.code}:${String(currency.minorUnitScale)}`;
}

function buildSeries(
  buckets: readonly WealthSeriesBucketRange[],
  read: WealthSeriesRead,
): readonly WealthSeries[] {
  const currencies = new Map<string, Currency>();
  const remember = (currency: Currency): void => {
    currencies.set(currencyKey(currency), currency);
  };
  for (const { income } of read.flows) remember(income.currency);
  for (const { currency } of read.openingBalances) remember(currency);
  for (const { net } of read.balanceChanges) remember(net.currency);
  for (const { currency } of read.investments) remember(currency);

  return [...currencies.values()]
    .sort((left, right) =>
      left.code === right.code
        ? left.minorUnitScale - right.minorUnitScale
        : left.code < right.code
          ? -1
          : 1,
    )
    .map((currency) => ({
      currency,
      points: pointsOf(currency, buckets, read),
    }));
}

function pointsOf(
  currency: Currency,
  buckets: readonly WealthSeriesBucketRange[],
  read: WealthSeriesRead,
): readonly WealthSeriesPoint[] {
  const key = currencyKey(currency);
  const zero = Money.fromMinorUnits(0n, currency);
  const same = (money: Money): boolean => currencyKey(money.currency) === key;
  const investments = read.investments.filter(
    (investment) => currencyKey(investment.currency) === key,
  );
  let balance = read.openingBalances
    .filter(same)
    .reduce((total, amount) => total.add(amount), zero);

  return buckets.map((bucket) => {
    const flows = read.flows.filter(
      (flow) => flow.bucketKey === bucket.key && same(flow.income),
    );
    const income = flows.reduce((total, flow) => total.add(flow.income), zero);
    const expense = flows.reduce(
      (total, flow) => total.add(flow.expense),
      zero,
    );
    balance = read.balanceChanges
      .filter((change) => change.bucketKey === bucket.key && same(change.net))
      .reduce((total, change) => total.add(change.net), balance);

    let contributions = zero;
    let redemptions = zero;
    for (const investment of investments)
      for (const event of investment.events) {
        if (!inRange(event.occurredOn, bucket.from, bucket.to)) continue;
        if (event.kind === 'contribution')
          contributions = contributions.add(event.amount);
        if (event.kind === 'redemption')
          redemptions = redemptions.add(event.amount);
      }

    const position = positionAt(investments, bucket.to.addDays(-1), zero);
    return {
      balance,
      expense,
      from: bucket.from,
      income,
      investmentContributions: contributions,
      investmentNetFlow: contributions.subtract(redemptions),
      investmentPosition: position.missing === 0 ? position.total : null,
      investmentRedemptions: redemptions,
      key: bucket.key,
      net: income.subtract(expense),
      positionMissingCount: position.missing,
      positionUnavailable: position.missing > 0,
      to: bucket.to,
    };
  });
}

function inRange(date: CivilDate, from: CivilDate, to: CivilDate): boolean {
  return date.compare(from) >= 0 && date.compare(to) < 0;
}

/**
 * Effective value (ADR-044) of the investments started by `lastDay`: the
 * declared value plus the flows dated after its reference date and up to
 * `lastDay`. An investment whose valuation is missing or dated after
 * `lastDay` has no known position on that day and is counted as missing;
 * no value is inferred from the flows alone.
 */
function positionAt(
  investments: readonly WealthSeriesInvestment[],
  lastDay: CivilDate,
  zero: Money,
): Readonly<{ total: Money; missing: number }> {
  let total = zero;
  let missing = 0;
  for (const investment of investments) {
    if (investment.startDate.compare(lastDay) > 0) continue;
    const valuation = investment.valuation;
    if (
      valuation === null ||
      valuation.referenceDate.compare(lastDay) > 0 ||
      currencyKey(valuation.amount.currency) !== currencyKey(zero.currency)
    ) {
      missing += 1;
      continue;
    }
    let value = valuation.amount;
    for (const event of investment.events) {
      if (
        event.occurredOn.compare(valuation.referenceDate) <= 0 ||
        event.occurredOn.compare(lastDay) > 0
      )
        continue;
      if (event.kind === 'redemption') value = value.subtract(event.amount);
      else if (event.kind === 'contribution' || event.reinvested)
        value = value.add(event.amount);
    }
    total = total.add(value);
  }
  return { missing, total };
}

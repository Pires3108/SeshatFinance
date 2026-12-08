import type {
  WealthSeriesInvestment,
  WealthSeriesInvestmentEvent,
  WealthSeriesQuery,
  WealthSeriesRead,
  WealthSeriesReader,
} from '@seshat/application';
import { CivilDate, Currency, Money } from '@seshat/domain';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import {
  civilBeforePredicate,
  JOURNAL_FROM,
  journalPredicate,
  journalSelectionPredicate,
  SIGNED_TRANSACTION_AMOUNT,
  TRANSACTION_CIVIL_DATE,
  uuids,
} from '../transactions/index.js';

type FlowRow = Readonly<{
  bucket_key: string;
  currency_code: string;
  currency_minor_unit_scale: number;
  inflow: string;
  outflow: string;
}>;

type AmountRow = Readonly<{
  currency_code: string;
  currency_minor_unit_scale: number;
  amount: string;
}>;

type ChangeRow = AmountRow & Readonly<{ bucket_key: string }>;

type InvestmentRow = Readonly<{
  id: string;
  currency_code: string;
  currency_minor_unit_scale: number;
  start_date: string;
  value_amount: string | null;
  value_currency_code: string | null;
  value_currency_minor_unit_scale: number | null;
  reference_date: string | null;
}>;

type EventRow = Readonly<{
  investment_id: string;
  kind: string;
  amount: string;
  currency_code: string;
  currency_minor_unit_scale: number;
  occurred_on: string;
  reinvested: boolean;
}>;

/** Bounded wait and run time of the series snapshot transaction. */
const SERIES_TRANSACTION_MS = 15_000;

/**
 * The wealth series in PostgreSQL (US-067, ADR-050). Income and expense use
 * the journal predicate (ADR-049) with the same period, accounts, categories
 * and default lifecycle, so each bucket equals the journal totals of its
 * range. The balance uses the same selection without the category filter,
 * plus the initial balance of the selected active and archived accounts.
 * Investments ignore both filters. Every read shares one REPEATABLE READ
 * snapshot and every predicate includes the owner.
 */
export class PrismaWealthSeriesReader implements WealthSeriesReader {
  public constructor(private readonly client: PrismaClient) {}

  public readSeries(query: WealthSeriesQuery): Promise<WealthSeriesRead> {
    return this.client.$transaction(
      async (client) => {
        const format = query.granularity === 'year' ? 'YYYY' : 'YYYY-MM';
        const bucket = Prisma.sql`to_char(${TRANSACTION_CIVIL_DATE}, ${format})`;
        const balanceSelection = { accountIds: query.accountIds };

        const flows = await client.$queryRaw<FlowRow[]>`
          SELECT ${bucket} AS "bucket_key",
            t."currency_code"::text AS "currency_code",
            t."currency_minor_unit_scale",
            COALESCE(SUM(t."amount_minor_units")
              FILTER (WHERE t."kind"::text = 'income'), 0)::text AS "inflow",
            COALESCE(SUM(t."amount_minor_units")
              FILTER (WHERE t."kind"::text = 'expense'), 0)::text AS "outflow"
          FROM ${JOURNAL_FROM}
          WHERE ${journalPredicate(query.ownerId, {
            accountIds: query.accountIds,
            categoryIds: query.categoryIds,
            from: query.from,
            to: query.to,
          })}
          GROUP BY 1, 2, 3`;

        const changes = await client.$queryRaw<ChangeRow[]>`
          SELECT ${bucket} AS "bucket_key",
            t."currency_code"::text AS "currency_code",
            t."currency_minor_unit_scale",
            SUM(${SIGNED_TRANSACTION_AMOUNT})::text AS "amount"
          FROM ${JOURNAL_FROM}
          WHERE ${journalPredicate(query.ownerId, {
            ...balanceSelection,
            from: query.from,
            to: query.to,
          })}
          GROUP BY 1, 2, 3`;

        const accountFilter =
          query.accountIds === undefined
            ? Prisma.empty
            : Prisma.sql`AND a."id" IN (${uuids(query.accountIds)})`;
        const initial = await client.$queryRaw<AmountRow[]>`
          SELECT a."currency_code"::text AS "currency_code",
            a."currency_minor_unit_scale",
            SUM(a."initial_balance_minor_units")::text AS "amount"
          FROM "accounts" a
          WHERE a."owner_id" = ${query.ownerId}::uuid
            AND a."lifecycle"::text IN ('active', 'archived') ${accountFilter}
          GROUP BY 1, 2`;
        const before = await client.$queryRaw<AmountRow[]>`
          SELECT t."currency_code"::text AS "currency_code",
            t."currency_minor_unit_scale",
            SUM(${SIGNED_TRANSACTION_AMOUNT})::text AS "amount"
          FROM ${JOURNAL_FROM}
          WHERE ${journalSelectionPredicate(query.ownerId, balanceSelection)}
            AND ${civilBeforePredicate(query.from)}
          GROUP BY 1, 2`;

        const investments = await client.$queryRaw<InvestmentRow[]>`
          SELECT i."id"::text AS "id",
            i."currency_code"::text AS "currency_code",
            i."currency_minor_unit_scale",
            to_char(i."start_date", 'YYYY-MM-DD') AS "start_date",
            v."amount_minor_units"::text AS "value_amount",
            v."currency_code"::text AS "value_currency_code",
            v."currency_minor_unit_scale" AS "value_currency_minor_unit_scale",
            to_char(v."reference_date", 'YYYY-MM-DD') AS "reference_date"
          FROM "investments" i
          LEFT JOIN "investment_current_values" v
            ON v."investment_id" = i."id" AND v."owner_id" = i."owner_id"
          WHERE i."owner_id" = ${query.ownerId}::uuid
            AND i."lifecycle" <> 'trashed'
          ORDER BY i."id"`;
        const events = await client.$queryRaw<EventRow[]>`
          SELECT e."investment_id"::text AS "investment_id", e."kind",
            e."amount_minor_units"::text AS "amount",
            e."currency_code"::text AS "currency_code",
            e."currency_minor_unit_scale",
            to_char(e."occurred_on", 'YYYY-MM-DD') AS "occurred_on",
            e."account_id" IS NULL AS "reinvested"
          FROM "investment_events" e
          JOIN "investments" i
            ON i."id" = e."investment_id" AND i."owner_id" = e."owner_id"
          WHERE e."owner_id" = ${query.ownerId}::uuid
            AND i."lifecycle" <> 'trashed'
            AND e."lifecycle" = 'active'
            AND e."kind" IN ('contribution', 'redemption', 'yield',
              'dividend', 'interest')
            AND e."occurred_on" < ${query.to.toString()}::date
          ORDER BY e."occurred_on", e."id"`;

        return {
          balanceChanges: changes.map((row) => ({
            bucketKey: row.bucket_key,
            net: money(row.amount, row),
          })),
          flows: flows.map((row) => ({
            bucketKey: row.bucket_key,
            expense: money(row.outflow, row),
            income: money(row.inflow, row),
          })),
          investments: investmentsOf(investments, events),
          openingBalances: [...initial, ...before].map((row) =>
            money(row.amount, row),
          ),
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: SERIES_TRANSACTION_MS,
        timeout: SERIES_TRANSACTION_MS,
      },
    );
  }
}

function money(
  minorUnits: string,
  row: Readonly<{ currency_code: string; currency_minor_unit_scale: number }>,
): Money {
  return Money.fromMinorUnits(
    BigInt(minorUnits),
    Currency.create(row.currency_code, row.currency_minor_unit_scale),
  );
}

function investmentsOf(
  rows: readonly InvestmentRow[],
  events: readonly EventRow[],
): readonly WealthSeriesInvestment[] {
  const byInvestment = new Map<string, WealthSeriesInvestmentEvent[]>();
  for (const event of events) {
    const list = byInvestment.get(event.investment_id) ?? [];
    list.push({
      amount: money(event.amount, event),
      kind:
        event.kind === 'contribution' || event.kind === 'redemption'
          ? event.kind
          : 'income',
      occurredOn: CivilDate.parse(event.occurred_on),
      reinvested: event.reinvested,
    });
    byInvestment.set(event.investment_id, list);
  }
  return rows.map((row) => ({
    currency: Currency.create(row.currency_code, row.currency_minor_unit_scale),
    events: byInvestment.get(row.id) ?? [],
    id: row.id,
    startDate: CivilDate.parse(row.start_date),
    valuation:
      row.value_amount === null ||
      row.value_currency_code === null ||
      row.value_currency_minor_unit_scale === null ||
      row.reference_date === null
        ? null
        : {
            amount: money(row.value_amount, {
              currency_code: row.value_currency_code,
              currency_minor_unit_scale: row.value_currency_minor_unit_scale,
            }),
            referenceDate: CivilDate.parse(row.reference_date),
          },
  }));
}

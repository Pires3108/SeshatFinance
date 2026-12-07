import type {
  JournalCursor,
  JournalEntry,
  JournalTotal,
  TransactionJournalFilters,
  TransactionJournalQuery,
  TransactionJournalRead,
  TransactionJournalRepository,
} from '@seshat/application';
import { Currency, Money } from '@seshat/domain';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { restoreTransaction } from './prisma-transaction-repository.js';

type QueryClient = Prisma.TransactionClient;

type PageRow = Readonly<{
  id: string;
  occurred_at_key: string;
  civil_date: string;
  time_zone: string;
  is_subscription: boolean;
  card_settlement: boolean;
  account_trashed: boolean;
}>;

type TotalRow = Readonly<{
  currency_code: string;
  currency_minor_unit_scale: number;
  inflow: string;
  outflow: string;
  count: number;
}>;

/** Signed amount: income positive, expense negative, in minor units. */
const SIGNED_AMOUNT = Prisma.sql`(CASE WHEN t."kind"::text = 'income'
  THEN t."amount_minor_units" ELSE -t."amount_minor_units" END)`;
const CURRENCY = Prisma.sql`t."currency_code"::text COLLATE "C"`;
const DAY_MS = 86_400_000;

/**
 * The journal in PostgreSQL (US-069, ADR-049). The period, the filters and
 * the ownership are one SQL predicate shared by the page and the totals, so
 * both describe the same set; the page and the totals are read in one
 * REPEATABLE READ snapshot. Ids of other owners match no row.
 */
export class PrismaTransactionJournalReader implements TransactionJournalRepository {
  public constructor(private readonly client: PrismaClient) {}

  public readJournal(
    query: TransactionJournalQuery,
  ): Promise<TransactionJournalRead> {
    return this.client.$transaction(
      async (client) => {
        const where = journalPredicate(query.ownerId, query.filters);
        const rows = await client.$queryRaw<PageRow[]>`
          SELECT t."id"::text AS "id",
            to_char(t."occurred_at" AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurred_at_key",
            to_char((t."occurred_at" AT TIME ZONE t."time_zone")::date,
              'YYYY-MM-DD') AS "civil_date",
            t."time_zone", t."is_subscription",
            EXISTS (
              SELECT 1 FROM "invoice_settlements" s
              WHERE s."transaction_id" = t."id" AND s."owner_id" = t."owner_id"
            ) AS "card_settlement",
            a."lifecycle"::text = 'trashed' AS "account_trashed"
          FROM "transactions" t
          JOIN "accounts" a
            ON a."id" = t."account_id" AND a."owner_id" = t."owner_id"
          WHERE ${where} ${afterCursor(query.after)}
          ORDER BY ${orderBy(query)}
          LIMIT ${query.limit}::int`;
        const totals = await client.$queryRaw<TotalRow[]>`
          SELECT t."currency_code"::text AS "currency_code",
            t."currency_minor_unit_scale",
            COALESCE(SUM(t."amount_minor_units")
              FILTER (WHERE t."kind"::text = 'income'), 0)::text AS "inflow",
            COALESCE(SUM(t."amount_minor_units")
              FILTER (WHERE t."kind"::text = 'expense'), 0)::text AS "outflow",
            COUNT(*)::int AS "count"
          FROM "transactions" t
          JOIN "accounts" a
            ON a."id" = t."account_id" AND a."owner_id" = t."owner_id"
          WHERE ${where}
          GROUP BY t."currency_code", t."currency_minor_unit_scale"
          ORDER BY ${CURRENCY}, t."currency_minor_unit_scale"`;
        return {
          entries: await entriesOf(client, query.ownerId, rows),
          totals: totals.map(totalOf),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}

async function entriesOf(
  client: QueryClient,
  ownerId: string,
  rows: readonly PageRow[],
): Promise<readonly JournalEntry[]> {
  if (rows.length === 0) return [];
  const records = await client.transaction.findMany({
    include: { tagAssignments: { select: { tagId: true } } },
    where: { id: { in: rows.map((row) => row.id) }, ownerId },
  });
  const byId = new Map(records.map((record) => [record.id, record]));
  return rows.map((row) => {
    const record = byId.get(row.id);
    if (record === undefined) throw new Error('Journal entry vanished.');
    return {
      accountTrashed: row.account_trashed,
      cardSettlement: row.card_settlement,
      civilDate: row.civil_date,
      occurredAtKey: row.occurred_at_key,
      subscription: row.is_subscription,
      timeZone: row.time_zone,
      transaction: restoreTransaction(record),
    };
  });
}

function totalOf(row: TotalRow): JournalTotal {
  const currency = Currency.create(
    row.currency_code,
    row.currency_minor_unit_scale,
  );
  const inflow = Money.fromMinorUnits(BigInt(row.inflow), currency);
  const outflow = Money.fromMinorUnits(BigInt(row.outflow), currency);
  return {
    count: row.count,
    inflow,
    net: inflow.subtract(outflow),
    outflow,
  };
}

/** The filtered set, without cursor or limit. */
function journalPredicate(
  ownerId: string,
  filters: TransactionJournalFilters,
): Prisma.Sql {
  const from = filters.from.toString();
  const to = filters.to.toString();
  // Candidates in a window widened by one day on each side cover every UTC
  // offset; the civil date of each row in its own zone decides (ADR-034).
  const lower = new Date(Date.parse(`${from}T00:00:00.000Z`) - DAY_MS);
  const upper = new Date(Date.parse(`${to}T00:00:00.000Z`) + DAY_MS);
  const parts: Prisma.Sql[] = [
    Prisma.sql`t."owner_id" = ${ownerId}::uuid`,
    Prisma.sql`t."eliminated_at" IS NULL`,
    Prisma.sql`t."occurred_at" >= ${lower} AND t."occurred_at" < ${upper}`,
    Prisma.sql`(t."occurred_at" AT TIME ZONE t."time_zone")::date >= ${from}::date`,
    Prisma.sql`(t."occurred_at" AT TIME ZONE t."time_zone")::date < ${to}::date`,
    lifecyclePredicate(filters.lifecycle),
  ];
  if (filters.accountIds !== undefined)
    parts.push(Prisma.sql`t."account_id" IN (${uuids(filters.accountIds)})`);
  if (filters.kind !== undefined)
    parts.push(Prisma.sql`t."kind"::text = ${filters.kind}`);
  if (filters.categoryIds !== undefined) {
    const ids = uuids(filters.categoryIds);
    parts.push(
      Prisma.sql`(t."category_id" IN (${ids}) OR t."subcategory_id" IN (${ids}))`,
    );
  }
  if (filters.counterpartyIds !== undefined)
    parts.push(
      Prisma.sql`t."counterparty_id" IN (${uuids(filters.counterpartyIds)})`,
    );
  if (filters.costCenterIds !== undefined)
    parts.push(
      Prisma.sql`t."cost_center_id" IN (${uuids(filters.costCenterIds)})`,
    );
  if (filters.tagIds !== undefined)
    parts.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "transaction_tags" tt
      WHERE tt."transaction_id" = t."id" AND tt."owner_id" = t."owner_id"
        AND tt."tag_id" IN (${uuids(filters.tagIds)}))`);
  if (filters.subscription !== undefined)
    parts.push(
      Prisma.sql`t."is_subscription" = ${filters.subscription}::boolean`,
    );
  if (filters.debt !== undefined)
    parts.push(
      negate(
        filters.debt,
        Prisma.sql`EXISTS (
          SELECT 1 FROM "invoice_settlements" s
          WHERE s."transaction_id" = t."id" AND s."owner_id" = t."owner_id")`,
      ),
    );
  if (filters.installment !== undefined)
    parts.push(negate(filters.installment, settlesInstallment()));
  return Prisma.join(parts, ' AND ');
}

/**
 * Default: active and archived entries (INV-010). The trash is listed only
 * when requested (RN-005, INV-009), and an entry of an account in the trash
 * is listed with the trash, as in the global search (ADR-048).
 */
function lifecyclePredicate(
  lifecycle: TransactionJournalFilters['lifecycle'],
): Prisma.Sql {
  const accountTrashed = Prisma.sql`a."lifecycle"::text = 'trashed'`;
  if (lifecycle === 'trashed')
    return Prisma.sql`(t."lifecycle"::text = 'trashed' OR ${accountTrashed})`;
  const own =
    lifecycle === undefined
      ? Prisma.sql`t."lifecycle"::text <> 'trashed'`
      : Prisma.sql`t."lifecycle"::text = ${lifecycle}`;
  return Prisma.sql`(${own} AND NOT ${accountTrashed})`;
}

/**
 * The entry settles an invoice whose cycle has an installment charge of the
 * same card: an installment not removed by a non-reversed prepayment or
 * renegotiation of an earlier cycle (INV-017, ADR-042).
 */
function settlesInstallment(): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "invoice_settlements" s
    JOIN "card_installments" i
      ON i."owner_id" = s."owner_id" AND i."card_id" = s."card_id"
      AND i."cycle_closes_on" = s."invoice_closes_on"
    WHERE s."transaction_id" = t."id" AND s."owner_id" = t."owner_id"
      AND NOT EXISTS (
        SELECT 1 FROM "card_installment_plan_changes" c
        WHERE c."plan_id" = i."plan_id" AND c."owner_id" = i."owner_id"
          AND c."kind" IN ('prepayment', 'renegotiation')
          AND c."effective_cycle_closes_on" < i."cycle_closes_on"
          AND NOT EXISTS (
            SELECT 1 FROM "card_installment_plan_changes" r
            WHERE r."kind" = 'reversal' AND r."reversed_change_id" = c."id"
          )
      ))`;
}

function negate(wanted: boolean, condition: Prisma.Sql): Prisma.Sql {
  return wanted ? condition : Prisma.sql`NOT ${condition}`;
}

function uuids(values: readonly string[]): Prisma.Sql {
  return Prisma.join(values.map((value) => Prisma.sql`${value}::uuid`));
}

function orderBy(query: TransactionJournalQuery): Prisma.Sql {
  const direction =
    query.direction === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  if (query.sort === 'date')
    return Prisma.sql`t."occurred_at" ${direction}, t."id" ${direction}`;
  // Currency first and always ascending (RII-007, S11 decision); the
  // direction applies to the amount within each currency.
  return Prisma.sql`${CURRENCY} ASC, t."currency_minor_unit_scale" ASC,
    ${SIGNED_AMOUNT} ${direction}, t."id" ${direction}`;
}

/** Strictly after the cursor in the same total order as ORDER BY. */
function afterCursor(cursor: JournalCursor | null): Prisma.Sql {
  if (cursor === null) return Prisma.empty;
  const later = cursor.direction === 'asc' ? Prisma.sql`>` : Prisma.sql`<`;
  if (cursor.sort === 'date')
    return Prisma.sql`AND (t."occurred_at", t."id") ${later}
      (${cursor.occurredAt}::timestamptz, ${cursor.id}::uuid)`;
  const code = Prisma.sql`${cursor.currencyCode}::text COLLATE "C"`;
  const scale = cursor.currencyMinorUnitScale;
  return Prisma.sql`AND (
    ${CURRENCY} > ${code}
    OR (${CURRENCY} = ${code} AND t."currency_minor_unit_scale" > ${scale}::int)
    OR (${CURRENCY} = ${code} AND t."currency_minor_unit_scale" = ${scale}::int
      AND (${SIGNED_AMOUNT}, t."id") ${later}
        (${cursor.signedMinorUnits.toString()}::numeric, ${cursor.id}::uuid))
  )`;
}

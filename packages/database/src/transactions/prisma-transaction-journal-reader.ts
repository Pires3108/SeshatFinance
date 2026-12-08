import type {
  JournalCursor,
  JournalEntry,
  JournalTotal,
  TransactionJournalQuery,
  TransactionJournalRead,
  TransactionJournalRepository,
} from '@seshat/application';
import { Currency, Money } from '@seshat/domain';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { restoreTransaction } from './prisma-transaction-repository.js';
import {
  JOURNAL_FROM,
  journalPredicate,
  SIGNED_TRANSACTION_AMOUNT,
} from './transaction-journal-sql.js';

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

const SIGNED_AMOUNT = SIGNED_TRANSACTION_AMOUNT;
const CURRENCY = Prisma.sql`t."currency_code"::text COLLATE "C"`;
/** Bounded wait and run time of the journal snapshot transaction. */
const JOURNAL_TRANSACTION_MS = 15_000;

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
          FROM ${JOURNAL_FROM}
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
          FROM ${JOURNAL_FROM}
          WHERE ${where}
          GROUP BY t."currency_code", t."currency_minor_unit_scale"
          ORDER BY ${CURRENCY}, t."currency_minor_unit_scale"`;
        return {
          entries: await entriesOf(client, query.ownerId, rows),
          totals: totals.map(totalOf),
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: JOURNAL_TRANSACTION_MS,
        timeout: JOURNAL_TRANSACTION_MS,
      },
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

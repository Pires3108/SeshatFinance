import type { TransactionJournalFilters } from '@seshat/application';
import type { CivilDate } from '@seshat/domain';

import { installmentNotRemoved } from '../cards/card-installment-sql.js';
import { Prisma } from '../generated/prisma/client.js';

/**
 * The journal selection in SQL (US-069, ADR-049), shared by the journal and
 * by the wealth series (US-067, ADR-050) so both read the same set of
 * transactions for the same period and filters. Every fragment expects the
 * transaction as `t` joined to its account as `a` on id and owner.
 */

const DAY_MS = 86_400_000;

/** Civil date of the row in its own IANA zone (ADR-034). */
export const TRANSACTION_CIVIL_DATE = Prisma.sql`(t."occurred_at" AT TIME ZONE t."time_zone")::date`;

/** Signed amount: income positive, expense negative, in minor units. */
export const SIGNED_TRANSACTION_AMOUNT = Prisma.sql`(CASE WHEN t."kind"::text = 'income'
  THEN t."amount_minor_units" ELSE -t."amount_minor_units" END)`;

/** The transaction joined to its account, both of the same owner. */
export const JOURNAL_FROM = Prisma.sql`"transactions" t
  JOIN "accounts" a
    ON a."id" = t."account_id" AND a."owner_id" = t."owner_id"`;

export type JournalSelection = Omit<TransactionJournalFilters, 'from' | 'to'>;

/** The filtered set of the journal, without cursor or limit. */
export function journalPredicate(
  ownerId: string,
  filters: TransactionJournalFilters,
): Prisma.Sql {
  return Prisma.sql`${journalSelectionPredicate(ownerId, filters)}
    AND ${civilPeriodPredicate(filters.from, filters.to)}`;
}

/**
 * Rows whose civil date is in `[from, to)`. Candidates in a window widened
 * by one day on each side cover every UTC offset; the civil date of each row
 * in its own zone decides (ADR-034, RII-012).
 */
export function civilPeriodPredicate(
  from: CivilDate,
  to: CivilDate,
): Prisma.Sql {
  const lower = new Date(
    Date.parse(`${from.toString()}T00:00:00.000Z`) - DAY_MS,
  );
  const upper = new Date(Date.parse(`${to.toString()}T00:00:00.000Z`) + DAY_MS);
  return Prisma.sql`t."occurred_at" >= ${lower} AND t."occurred_at" < ${upper}
    AND ${TRANSACTION_CIVIL_DATE} >= ${from.toString()}::date
    AND ${TRANSACTION_CIVIL_DATE} < ${to.toString()}::date`;
}

/** Rows whose civil date is before `to`, with the same widened window. */
export function civilBeforePredicate(to: CivilDate): Prisma.Sql {
  const upper = new Date(Date.parse(`${to.toString()}T00:00:00.000Z`) + DAY_MS);
  return Prisma.sql`t."occurred_at" < ${upper}
    AND ${TRANSACTION_CIVIL_DATE} < ${to.toString()}::date`;
}

/** Owner, lifecycle and filters of the journal, without the period. */
export function journalSelectionPredicate(
  ownerId: string,
  filters: JournalSelection,
): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    Prisma.sql`t."owner_id" = ${ownerId}::uuid`,
    Prisma.sql`t."eliminated_at" IS NULL`,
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
 * renegotiation of an earlier cycle, the same rule as the card module
 * (INV-017, ADR-042).
 */
function settlesInstallment(): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "invoice_settlements" s
    JOIN "card_installments" i
      ON i."owner_id" = s."owner_id" AND i."card_id" = s."card_id"
      AND i."cycle_closes_on" = s."invoice_closes_on"
    WHERE s."transaction_id" = t."id" AND s."owner_id" = t."owner_id"
      AND ${installmentNotRemoved('i')})`;
}

function negate(wanted: boolean, condition: Prisma.Sql): Prisma.Sql {
  return wanted ? condition : Prisma.sql`NOT ${condition}`;
}

export function uuids(values: readonly string[]): Prisma.Sql {
  return Prisma.join(values.map((value) => Prisma.sql`${value}::uuid`));
}

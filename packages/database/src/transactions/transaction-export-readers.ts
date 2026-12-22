import type { ExportCriteria, ExportRecordState } from '@seshat/application';
import { civilDateAt } from '@seshat/domain';

import {
  idsIn,
  idWindow,
  inPeriod,
  instant,
  instantWindow,
  money,
  optionalInstant,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';

/** What decides if a transaction is in a selection. */
export const transactionExportSelect = {
  account: { select: { lifecycle: true } },
  accountId: true,
  categoryId: true,
  counterpartyId: true,
  eliminatedAt: true,
  lifecycle: true,
  occurredAt: true,
  subcategoryId: true,
  timeZone: true,
} satisfies Prisma.TransactionSelect;

type SelectableTransaction = Prisma.TransactionGetPayload<{
  select: typeof transactionExportSelect;
}>;

/**
 * Candidates of a set that links to a transaction (transfers, refunds,
 * settlements...). It has no state here: `matchesLinkedTransaction` also
 * needs the links whose transaction is unavailable, to count them. Null
 * when no filter is in use: Prisma drops an empty predicate, and an `OR`
 * left without any matches nothing.
 */
export function linkedTransactionWhere(
  criteria: ExportCriteria | null,
): Prisma.TransactionWhereInput | null {
  const accounts = idsIn(criteria?.accountIds);
  const categories = idsIn(criteria?.categoryIds);
  const counterparties = idsIn(criteria?.counterpartyIds);
  const occurredAt = instantWindow(criteria);
  if (
    accounts === null &&
    categories === null &&
    counterparties === null &&
    occurredAt === null
  )
    return null;
  return {
    ...(categories === null
      ? {}
      : { OR: [{ categoryId: categories }, { subcategoryId: categories }] }),
    ...(accounts === null ? {} : { accountId: accounts }),
    ...(counterparties === null ? {} : { counterpartyId: counterparties }),
    ...(occurredAt === null ? {} : { occurredAt }),
  };
}

/**
 * Whether a link to this transaction is selected. A link has the state of
 * its transaction. One that names a transaction the export cannot hold (in
 * the trash without asking for it, or eliminated) is selected too: the plan
 * finds the relation unavailable, leaves the link out and counts it.
 */
export function matchesLinkedTransaction(
  row: SelectableTransaction,
  criteria: ExportCriteria,
): boolean {
  const { states } = criteria;
  const trashed =
    row.lifecycle === 'trashed' || row.account.lifecycle === 'trashed';
  const unavailable =
    row.eliminatedAt !== null || (trashed && !states.includes('trashed'));
  return (
    matchesFilters(row, criteria) &&
    (unavailable || states.includes(trashed ? 'trashed' : row.lifecycle))
  );
}

/** The exact rule of the filters for one transaction (ADR-049). */
function matchesFilters(
  row: SelectableTransaction,
  criteria: ExportCriteria,
): boolean {
  const oneOf = (ids: readonly string[], values: (string | null)[]): boolean =>
    ids.length === 0 ||
    values.some((value) => value !== null && ids.includes(value));
  return (
    oneOf(criteria.accountIds, [row.accountId]) &&
    oneOf(criteria.categoryIds, [row.categoryId, row.subcategoryId]) &&
    oneOf(criteria.counterpartyIds, [row.counterpartyId]) &&
    inPeriod(criteria, row.occurredAt, row.timeZone)
  );
}

/**
 * State of the entries themselves. When the trash is requested, an entry of
 * an account in the trash is part of it (ADR-048). When it is not, the entry
 * is still read: the plan leaves it out with its account and counts it.
 */
function stateWhere(
  states: readonly ExportRecordState[],
): Prisma.TransactionWhereInput {
  return {
    OR: [
      { lifecycle: { in: [...states] } },
      ...(states.includes('trashed')
        ? [{ account: { lifecycle: 'trashed' as const } }]
        : []),
    ],
  };
}

const transactions: ExportSetReader = async (client, query) => {
  const rows = await client.transaction.findMany({
    include: {
      account: { select: { lifecycle: true } },
      balanceAdjustment: { select: { id: true } },
      cardSettlement: { select: { id: true } },
      incomingTransfer: { select: { id: true } },
      investmentEvent: { select: { id: true } },
      outgoingTransfer: { select: { id: true } },
      refundEntryLink: { select: { kind: true } },
      tagAssignments: { orderBy: { tagId: 'asc' }, select: { tagId: true } },
    },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      AND: [
        stateWhere(query.states),
        linkedTransactionWhere(query.criteria) ?? {},
      ],
      eliminatedAt: null,
      id: idWindow(query),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches: query.criteria === null || matchesFilters(row, query.criteria),
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      amount: money(row.amountMinorUnits, row),
      archived_at: optionalInstant(row.archivedAt),
      category_id: row.categoryId,
      civil_date: civilDateAt(row.occurredAt, row.timeZone).toString(),
      cost_center_id: row.costCenterId,
      counterparty_id: row.counterpartyId,
      counterparty_name: row.counterpartyName,
      created_at: instant(row.createdAt),
      description: row.description,
      external_id: row.externalId,
      id: row.id,
      import_batch_id: row.importBatchId,
      kind: row.kind,
      lifecycle: row.lifecycle,
      nature: natureOf(row),
      observations: row.observations,
      occurred_at: instant(row.occurredAt),
      subcategory_id: row.subcategoryId,
      subscription: row.isSubscription,
      tag_ids: row.tagAssignments.map(({ tagId }) => tagId),
      time_zone: row.timeZone,
      trashed_at: optionalInstant(row.trashedAt),
      updated_at: instant(row.updatedAt),
    },
  }));
};

/**
 * What created the entry. Without it, a file of transactions alone would
 * show a transfer or an invoice payment as ordinary income or expense.
 */
function natureOf(
  row: Readonly<{
    balanceAdjustment: unknown;
    cardSettlement: unknown;
    incomingTransfer: unknown;
    investmentEvent: unknown;
    outgoingTransfer: unknown;
    refundEntryLink: Readonly<{ kind: 'refund' | 'compensation' }> | null;
  }>,
): string {
  if (row.outgoingTransfer !== null) return 'transfer-out';
  if (row.incomingTransfer !== null) return 'transfer-in';
  if (row.balanceAdjustment !== null) return 'balance-adjustment';
  if (row.cardSettlement !== null) return 'invoice-settlement';
  if (row.investmentEvent !== null) return 'investment-event';
  if (row.refundEntryLink !== null)
    return row.refundEntryLink.kind === 'refund'
      ? 'refund'
      : 'refund-compensation';
  return 'ordinary';
}

export const transactionExportReaders = { transactions };

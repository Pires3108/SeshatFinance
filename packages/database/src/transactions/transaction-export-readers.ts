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
  type ExportQuery,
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
 * Candidates for the selection, also used by the sets that link to a
 * transaction (transfers, refunds, settlements...). `matchesTransaction`
 * decides, because the period depends on the zone of each row.
 */
export function transactionExportWhere(
  query: ExportQuery,
): Prisma.TransactionWhereInput {
  const { criteria } = query;
  const accounts = idsIn(criteria?.accountIds);
  const categories = idsIn(criteria?.categoryIds);
  const counterparties = idsIn(criteria?.counterpartyIds);
  const occurredAt = instantWindow(criteria);
  return {
    AND: [
      stateWhere(query.states),
      categories === null
        ? {}
        : { OR: [{ categoryId: categories }, { subcategoryId: categories }] },
    ],
    eliminatedAt: null,
    ...(accounts === null ? {} : { accountId: accounts }),
    ...(counterparties === null ? {} : { counterpartyId: counterparties }),
    ...(occurredAt === null ? {} : { occurredAt }),
  };
}

/** The exact rule of the selection for one transaction (ADR-049). */
export function matchesTransaction(
  row: SelectableTransaction,
  criteria: ExportCriteria,
): boolean {
  const oneOf = (ids: readonly string[], values: (string | null)[]): boolean =>
    ids.length === 0 ||
    values.some((value) => value !== null && ids.includes(value));
  return (
    row.eliminatedAt === null &&
    criteria.states.includes(stateOf(row)) &&
    oneOf(criteria.accountIds, [row.accountId]) &&
    oneOf(criteria.categoryIds, [row.categoryId, row.subcategoryId]) &&
    oneOf(criteria.counterpartyIds, [row.counterpartyId]) &&
    inPeriod(criteria, row.occurredAt, row.timeZone)
  );
}

/** An entry of an account in the trash is in the trash too (ADR-048). */
function stateOf(row: SelectableTransaction): ExportRecordState {
  return row.account.lifecycle === 'trashed' ? 'trashed' : row.lifecycle;
}

function stateWhere(
  states: readonly ExportRecordState[],
): Prisma.TransactionWhereInput {
  const own = states.filter((state) => state !== 'trashed');
  return {
    OR: [
      {
        account: { lifecycle: { not: 'trashed' } },
        lifecycle: { in: own },
      },
      ...(states.includes('trashed')
        ? [
            { lifecycle: 'trashed' as const },
            { account: { lifecycle: 'trashed' as const } },
          ]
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
      ...transactionExportWhere(query),
      id: idWindow(query),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches: query.criteria === null || matchesTransaction(row, query.criteria),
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

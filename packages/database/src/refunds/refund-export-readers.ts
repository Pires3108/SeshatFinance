import {
  idWindow,
  instant,
  type ExportSetReader,
} from '../exports/export-query.js';
import {
  linkedTransactionWhere,
  matchesLinkedTransaction,
  transactionExportSelect,
} from '../transactions/transaction-export-readers.js';

/** Selected when the expense or the refund entry is. */
const refundLinks: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const linked = linkedTransactionWhere(criteria);
  const rows = await client.refundLink.findMany({
    include: {
      entryTransaction: { select: transactionExportSelect },
      expenseTransaction: { select: transactionExportSelect },
    },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(criteria === null
        ? {}
        : {
            OR: [{ expenseTransaction: linked }, { entryTransaction: linked }],
          }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches:
      criteria === null ||
      matchesLinkedTransaction(row.expenseTransaction, criteria) ||
      matchesLinkedTransaction(row.entryTransaction, criteria),
    ownerId: row.ownerId,
    values: {
      compensates_refund_id: row.compensatesRefundId,
      created_at: instant(row.createdAt),
      entry_transaction_id: row.entryTransactionId,
      expense_transaction_id: row.expenseTransactionId,
      id: row.id,
      kind: row.kind,
      reason: row.reason,
    },
  }));
};

export const refundExportReaders = { refund_links: refundLinks };

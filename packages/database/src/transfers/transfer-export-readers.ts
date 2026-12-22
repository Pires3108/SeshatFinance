import {
  idWindow,
  instant,
  type ExportSetReader,
} from '../exports/export-query.js';
import {
  matchesTransaction,
  transactionExportSelect,
  transactionExportWhere,
} from '../transactions/transaction-export-readers.js';

/** Selected when either leg is. */
const transfers: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const leg = transactionExportWhere(query);
  const rows = await client.transfer.findMany({
    include: {
      destinationTransaction: { select: transactionExportSelect },
      sourceTransaction: { select: transactionExportSelect },
    },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(criteria === null
        ? {}
        : {
            OR: [{ sourceTransaction: leg }, { destinationTransaction: leg }],
          }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches:
      criteria === null ||
      matchesTransaction(row.sourceTransaction, criteria) ||
      matchesTransaction(row.destinationTransaction, criteria),
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      destination_transaction_id: row.destinationTransactionId,
      id: row.id,
      source_transaction_id: row.sourceTransactionId,
    },
  }));
};

export const transferExportReaders = { transfers };

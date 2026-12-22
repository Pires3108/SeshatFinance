import {
  idWindow,
  instant,
  money,
  type ExportSetReader,
} from '../exports/export-query.js';
import {
  linkedTransactionWhere,
  matchesLinkedTransaction,
  transactionExportSelect,
} from '../transactions/transaction-export-readers.js';

const balanceAdjustments: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const linked = linkedTransactionWhere(criteria);
  const rows = await client.balanceAdjustment.findMany({
    include: { transaction: { select: transactionExportSelect } },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(linked === null ? {} : { transaction: linked }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches:
      criteria === null || matchesLinkedTransaction(row.transaction, criteria),
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      created_at: instant(row.createdAt),
      difference: money(row.differenceMinorUnits, row),
      id: row.id,
      justification: row.justification,
      previous_balance: money(row.previousBalanceMinorUnits, row),
      reported_balance: money(row.reportedBalanceMinorUnits, row),
      transaction_id: row.transactionId,
    },
  }));
};

export const adjustmentExportReaders = {
  balance_adjustments: balanceAdjustments,
};

import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/**
 * Balance adjustments are the reconciliation of Seshat (US-033): the owner
 * declares the real balance and the difference is recorded. One recorded
 * after the entries counted them in the reconciled balance, so it rests on
 * them. With its own entry in the trash it has no effect and stops blocking.
 */
export function reconciliationDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({
      accountId,
      ownerId,
      recordedSince,
      transactionIds,
    }) => {
      if (transactionIds.length === 0) return [];
      const rows = await client.balanceAdjustment.findMany({
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, transactionId: true },
        where: {
          accountId,
          createdAt: { gte: recordedSince },
          ownerId,
          transaction: { lifecycle: { not: 'trashed' } },
        },
      });
      const own = new Set(transactionIds);
      return rows.map((row) => ({
        kind: 'reconciliation',
        resourceId: row.id,
        transactionId: own.has(row.transactionId) ? row.transactionId : null,
      }));
    },
  };
}

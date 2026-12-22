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
      const rows = await client.$queryRaw<
        { id: string; entryId: string; occurredOn: string }[]
      >`
        SELECT adjustment."id"::text AS "id",
          entry."id"::text AS "entryId",
          to_char((entry."occurred_at" AT TIME ZONE entry."time_zone")::date, 'YYYY-MM-DD')
            AS "occurredOn"
        FROM "balance_adjustments" AS adjustment
        JOIN "transactions" AS entry ON entry."id" = adjustment."transaction_id"
        WHERE adjustment."owner_id" = ${ownerId}::uuid
          AND adjustment."account_id" = ${accountId}::uuid
          AND adjustment."created_at" >= ${recordedSince}
          AND entry."lifecycle" <> 'trashed'
        ORDER BY adjustment."created_at", adjustment."id"`;
      const own = new Set(transactionIds);
      return rows.map((row) => ({
        dependentEntry: { id: row.entryId, occurredOn: row.occurredOn },
        kind: 'reconciliation',
        resourceId: row.id,
        transactionId: own.has(row.entryId) ? row.entryId : null,
      }));
    },
  };
}

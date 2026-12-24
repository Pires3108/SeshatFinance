import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/**
 * A refund or compensation whose entry is still in effect. With that entry in
 * the trash it has no effect and stops blocking; it cannot be restored after
 * the expense is eliminated (PrismaTransactionRepository.save).
 */
export function refundDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({ ownerId, transactionIds }) => {
      const rows = await client.$queryRaw<
        {
          resourceId: string;
          transactionId: string;
          entryId: string;
          occurredOn: string;
        }[]
      >`
        SELECT link."id"::text AS "resourceId",
          CASE WHEN link."expense_transaction_id" = ANY(${[...transactionIds]}::uuid[])
            THEN link."expense_transaction_id" ELSE link."entry_transaction_id"
          END::text AS "transactionId",
          entry."id"::text AS "entryId",
          to_char((entry."occurred_at" AT TIME ZONE entry."time_zone")::date, 'YYYY-MM-DD')
            AS "occurredOn"
        FROM "refund_links" AS link
        JOIN "transactions" AS entry ON entry."id" = link."entry_transaction_id"
        WHERE entry."lifecycle" <> 'trashed'
          AND link."owner_id" = ${ownerId}::uuid
          AND (link."expense_transaction_id" = ANY(${[...transactionIds]}::uuid[])
            OR link."entry_transaction_id" = ANY(${[...transactionIds]}::uuid[]))
        ORDER BY link."created_at", link."id"`;
      return rows.map(({ entryId, occurredOn, resourceId, transactionId }) => ({
        dependentEntry: { id: entryId, occurredOn },
        kind: 'refund',
        resourceId,
        transactionId,
      }));
    },
  };
}

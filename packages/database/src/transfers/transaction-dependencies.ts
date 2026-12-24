import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/** Either leg of a transfer: a pair never loses one side (INV-007). */
export function transferDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({ ownerId, transactionIds }) => {
      const rows = await client.$queryRaw<
        { resourceId: string; transactionId: string }[]
      >`
        SELECT "id"::text AS "resourceId",
          CASE WHEN "source_transaction_id" = ANY(${[...transactionIds]}::uuid[])
            THEN "source_transaction_id" ELSE "destination_transaction_id"
          END::text AS "transactionId"
        FROM "transfers"
        WHERE "owner_id" = ${ownerId}::uuid
          AND ("source_transaction_id" = ANY(${[...transactionIds]}::uuid[])
            OR "destination_transaction_id" = ANY(${[...transactionIds]}::uuid[]))
        ORDER BY "created_at", "id"`;
      return rows.map((row) => ({
        ...row,
        dependentEntry: null,
        kind: 'transfer',
      }));
    },
  };
}

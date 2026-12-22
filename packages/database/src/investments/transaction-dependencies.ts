import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/** The account side of an investment event (ADR-044). */
export function investmentEventDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({ ownerId, transactionIds }) => {
      const rows = await client.$queryRaw<
        { resourceId: string; transactionId: string }[]
      >`
        SELECT "id"::text AS "resourceId",
          "transaction_id"::text AS "transactionId"
        FROM "investment_events"
        WHERE "owner_id" = ${ownerId}::uuid
          AND "transaction_id" = ANY(${[...transactionIds]}::uuid[])
        ORDER BY "created_at", "id"`;
      return rows.map((row) => ({
        ...row,
        dependentEntry: null,
        kind: 'investment-event',
      }));
    },
  };
}

import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/**
 * Each goal that counts part of the entry. A distribution the owner cleared
 * has no lines and no longer blocks (ADR-043).
 */
export function goalContributionDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({ ownerId, transactionIds }) => {
      const rows = await client.$queryRaw<
        { resourceId: string; transactionId: string }[]
      >`
        SELECT "goal_id"::text AS "resourceId",
          "source_transaction_id"::text AS "transactionId"
        FROM "goal_contributions"
        WHERE "owner_id" = ${ownerId}::uuid
          AND "source_transaction_id" = ANY(${[...transactionIds]}::uuid[])
        ORDER BY "source_transaction_id", "position"`;
      return rows.map((row) => ({ ...row, kind: 'goal-contribution' }));
    },
  };
}

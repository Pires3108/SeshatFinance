import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/**
 * Each goal that counts part of the entry. A distribution the owner cleared
 * has no lines and does not block, nor does one whose entry is in the trash:
 * it already counts as zero and stays so after the reversal (ADR-043).
 */
export function goalContributionDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({ ownerId, transactionIds }) => {
      const rows = await client.$queryRaw<
        { resourceId: string; transactionId: string }[]
      >`
        SELECT line."goal_id"::text AS "resourceId",
          line."source_transaction_id"::text AS "transactionId"
        FROM "goal_contributions" AS line
        JOIN "transactions" AS entry
          ON entry."id" = line."source_transaction_id"
        WHERE entry."lifecycle" <> 'trashed'
          AND line."owner_id" = ${ownerId}::uuid
          AND line."source_transaction_id" = ANY(${[...transactionIds]}::uuid[])
        ORDER BY line."source_transaction_id", line."position"`;
      return rows.map((row) => ({
        ...row,
        dependentEntry: null,
        kind: 'goal-contribution',
      }));
    },
  };
}

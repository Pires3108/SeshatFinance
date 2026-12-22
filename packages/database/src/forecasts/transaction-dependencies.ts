import type { TransactionDependencySource } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

/**
 * A declared realization still standing; an undone one does not block, as in
 * the elimination rule (ADR-045).
 */
export function forecastRealizationDependencies(
  client: Prisma.TransactionClient,
): TransactionDependencySource {
  return {
    listBlocking: async ({ ownerId, transactionIds }) => {
      const rows = await client.$queryRaw<
        { resourceId: string; transactionId: string }[]
      >`
        SELECT "id"::text AS "resourceId",
          "transaction_id"::text AS "transactionId"
        FROM "forecast_occurrence_resolutions"
        WHERE "owner_id" = ${ownerId}::uuid
          AND "transaction_id" = ANY(${[...transactionIds]}::uuid[])
          AND "undone_at" IS NULL
        ORDER BY "created_at", "id"`;
      return rows.map((row) => ({
        ...row,
        dependentEntry: null,
        kind: 'forecast-realization',
      }));
    },
  };
}

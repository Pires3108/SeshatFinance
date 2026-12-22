import type { ImportedEntry, ImportedEntryState } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

type BatchEntries = Readonly<{ ownerId: string; batchId: string }>;

/**
 * Entries recorded by an import batch, by id. With `lock` every row is taken
 * FOR UPDATE until commit: that conflicts with the edits and lifecycle
 * changes of any module and with the FOR KEY SHARE a foreign key takes when
 * a new link is inserted (US-080, ADR-055).
 */
export async function listImportedEntries(
  client: Prisma.TransactionClient,
  { batchId, ownerId }: BatchEntries,
  options: Readonly<{ lock: boolean }>,
): Promise<readonly ImportedEntry[]> {
  if (options.lock) {
    await client.$queryRaw`
      SELECT "id" FROM "transactions"
      WHERE "import_batch_id" = ${batchId}::uuid
        AND "owner_id" = ${ownerId}::uuid
      ORDER BY "id"
      FOR UPDATE`;
  }
  return client.$queryRaw<
    {
      id: string;
      description: string | null;
      occurredOn: string;
      state: ImportedEntryState;
    }[]
  >`
    SELECT
      "id"::text AS "id",
      "description",
      to_char(("occurred_at" AT TIME ZONE "time_zone")::date, 'YYYY-MM-DD')
        AS "occurredOn",
      CASE WHEN "eliminated_at" IS NOT NULL THEN 'eliminated'
        ELSE "lifecycle"::text END AS "state"
    FROM "transactions"
    WHERE "import_batch_id" = ${batchId}::uuid
      AND "owner_id" = ${ownerId}::uuid
    ORDER BY "id"`;
}

/**
 * Moves every remaining entry of the batch to the terminal elimination of
 * RII-026 in one statement: it leaves balances and ordinary reads and cannot
 * be restored, while the row, its batch link and its revisions stay. An
 * entry already in the trash keeps its trash instant. Returns how many
 * entries were withdrawn.
 */
export function withdrawImportedEntries(
  client: Prisma.TransactionClient,
  { batchId, ownerId }: BatchEntries,
  at: Date,
): Promise<number> {
  return client.$executeRaw`
    UPDATE "transactions"
    SET "lifecycle" = 'trashed',
      "trashed_at" =
        COALESCE("trashed_at", GREATEST("updated_at", ${at}::timestamptz)),
      "eliminated_at" = GREATEST("updated_at", ${at}::timestamptz),
      "updated_at" = GREATEST("updated_at", ${at}::timestamptz),
      "version" = "version" + 1
    WHERE "import_batch_id" = ${batchId}::uuid
      AND "owner_id" = ${ownerId}::uuid
      AND "eliminated_at" IS NULL`;
}

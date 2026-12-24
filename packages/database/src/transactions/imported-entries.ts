import type { ImportedEntry, ImportedEntryState } from '@seshat/application';

import type { Prisma } from '../generated/prisma/client.js';

type BatchEntries = Readonly<{ ownerId: string; batchId: string }>;

/**
 * Entries recorded by an import batch, by id. With `lock` every row is taken
 * FOR UPDATE until commit: that conflicts with the edits and lifecycle
 * changes of any module and with the FOR KEY SHARE a foreign key takes when
 * a new link is inserted (US-080, ADR-055). `edited` comes from the stored
 * revisions; those of tags, classification and lifecycle do not count.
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
      edited: boolean;
    }[]
  >`
    SELECT
      entry."id"::text AS "id",
      entry."description",
      to_char(
        (entry."occurred_at" AT TIME ZONE entry."time_zone")::date,
        'YYYY-MM-DD'
      ) AS "occurredOn",
      CASE WHEN entry."eliminated_at" IS NOT NULL THEN 'eliminated'
        ELSE entry."lifecycle"::text END AS "state",
      EXISTS (
        SELECT 1 FROM "transaction_revisions" AS revision
        WHERE revision."transaction_id" = entry."id"
          AND revision."owner_id" = entry."owner_id"
          AND (
            revision."before" -> 'amount', revision."before" -> 'kind',
            revision."before" -> 'occurredAt',
            revision."before" -> 'description'
          ) IS DISTINCT FROM (
            revision."after" -> 'amount', revision."after" -> 'kind',
            revision."after" -> 'occurredAt',
            revision."after" -> 'description'
          )
      ) AS "edited"
    FROM "transactions" AS entry
    WHERE entry."import_batch_id" = ${batchId}::uuid
      AND entry."owner_id" = ${ownerId}::uuid
    ORDER BY entry."id"`;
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

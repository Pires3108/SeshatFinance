import type {
  OwnedRecordSearchOptions,
  OwnedRecordSearchReader,
  OwnedRecordSummary,
} from '@seshat/application';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import {
  foldedColumn,
  searchOwnedText,
  visibleLifecycles,
} from '../search/owned-text-search.js';

/**
 * Owner's transactions by description (RF-070). Eliminated ones are never
 * listed; trashed ones only with the trash. A transaction of a trashed
 * account is effectively in the trash too: it is labeled `trashed` and only
 * listed with the trash, while `in_trash` keeps its own state for the route.
 */
export class PrismaTransactionSearchReader implements OwnedRecordSearchReader {
  public readonly type = 'transaction' as const;

  public constructor(private readonly client: PrismaClient) {}

  public search(
    ownerId: string,
    folded: string,
    options: OwnedRecordSearchOptions,
  ): Promise<readonly OwnedRecordSummary[]> {
    return searchOwnedText(
      this.client,
      this.type,
      Prisma.sql`
        SELECT id, title, NULL::text AS subtitle, lifecycle, account_id,
          in_trash, folded
        FROM (
          SELECT t.id, t.description AS title, t.account_id,
            CASE WHEN a.lifecycle::text = 'trashed' THEN 'trashed'
              ELSE t.lifecycle::text END AS lifecycle,
            t.lifecycle::text = 'trashed' AS in_trash,
            ${foldedColumn(Prisma.sql`t.description`)} AS folded
          FROM transactions t
          JOIN accounts a ON a.id = t.account_id AND a.owner_id = t.owner_id
          WHERE t.owner_id = ${ownerId}::uuid
            AND t.description IS NOT NULL
            AND t.eliminated_at IS NULL
        ) owned
        WHERE lifecycle IN ${visibleLifecycles(options.includeTrash)}
      `,
      folded,
      options,
    );
  }
}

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
 * listed; trashed ones only with the trash.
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
        SELECT id, description AS title, NULL::text AS subtitle,
          lifecycle::text AS lifecycle, account_id,
          ${foldedColumn(Prisma.sql`description`)} AS folded
        FROM transactions
        WHERE owner_id = ${ownerId}::uuid
          AND description IS NOT NULL
          AND eliminated_at IS NULL
          AND lifecycle::text IN ${visibleLifecycles(options.includeTrash)}
      `,
      folded,
      options,
    );
  }
}

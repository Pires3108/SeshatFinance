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

/** Owner's accounts by name (RF-070); trashed ones only with the trash. */
export class PrismaAccountSearchReader implements OwnedRecordSearchReader {
  public readonly type = 'account' as const;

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
        SELECT id, name AS title, institution AS subtitle,
          lifecycle::text AS lifecycle, NULL::uuid AS account_id,
          lifecycle::text = 'trashed' AS in_trash,
          ${foldedColumn(Prisma.sql`name`)} AS folded
        FROM accounts
        WHERE owner_id = ${ownerId}::uuid
          AND lifecycle::text IN ${visibleLifecycles(options.includeTrash)}
      `,
      folded,
      options,
    );
  }
}

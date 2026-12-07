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

/** Owner's investments by name (RF-070); trashed ones only with the trash. */
export class PrismaInvestmentSearchReader implements OwnedRecordSearchReader {
  public readonly type = 'investment' as const;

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
        SELECT id, name AS title, institution AS subtitle, lifecycle,
          NULL::uuid AS account_id, lifecycle = 'trashed' AS in_trash,
          ${foldedColumn(Prisma.sql`name`)} AS folded
        FROM investments
        WHERE owner_id = ${ownerId}::uuid
          AND lifecycle IN ${visibleLifecycles(options.includeTrash)}
      `,
      folded,
      options,
    );
  }
}

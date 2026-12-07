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

/** Owner's goals by name (RF-070): active, paused or archived. */
export class PrismaGoalSearchReader implements OwnedRecordSearchReader {
  public readonly type = 'goal' as const;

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
        SELECT id, name AS title, NULL::text AS subtitle, lifecycle,
          NULL::uuid AS account_id, FALSE AS in_trash,
          ${foldedColumn(Prisma.sql`name`)} AS folded
        FROM goals
        WHERE owner_id = ${ownerId}::uuid
          AND lifecycle IN ${visibleLifecycles(options.includeTrash)}
      `,
      folded,
      options,
    );
  }
}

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
 * Owner's counterparties by name (RF-070). Merged ones resolve to their
 * target and anonymized ones keep no name, so neither is listed. Inactive
 * ones are labeled `inactive`; eliminated ones are in the trash until
 * anonymized.
 */
export class PrismaCounterpartySearchReader implements OwnedRecordSearchReader {
  public readonly type = 'counterparty' as const;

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
        SELECT id, title, NULL::text AS subtitle, lifecycle,
          NULL::uuid AS account_id, lifecycle = 'trashed' AS in_trash, folded
        FROM (
          SELECT id, name AS title,
            CASE status::text WHEN 'eliminated' THEN 'trashed' ELSE status::text END
              AS lifecycle,
            ${foldedColumn(Prisma.sql`name`)} AS folded
          FROM counterparties
          WHERE owner_id = ${ownerId}::uuid
            AND status::text IN ('active', 'inactive', 'eliminated')
            AND anonymized_at IS NULL
        ) owned
        WHERE lifecycle IN ${visibleLifecycles(options.includeTrash)}
      `,
      folded,
      options,
    );
  }
}

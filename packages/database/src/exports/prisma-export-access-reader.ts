import type { ExportAccessReader, ExportSelection } from '@seshat/application';

import type { PrismaClient } from '../generated/prisma/client.js';
import { PrismaExportSource } from './prisma-export-snapshot-reader.js';

/** Current authorization of an export: the holder and every selected id. */
export class PrismaExportAccessReader implements ExportAccessReader {
  public constructor(private readonly client: PrismaClient) {}

  public async isAvailable(
    ownerId: string,
    selection: ExportSelection,
  ): Promise<boolean> {
    const holder = await this.client.userProfile.count({
      where: { id: ownerId, registrationConfirmed: true },
    });
    if (holder === 0) return false;
    const source = new PrismaExportSource(this.client, ownerId);
    for (const [set, ids] of [
      ['accounts', selection.accountIds],
      ['categories', selection.categoryIds],
      ['counterparties', selection.counterpartyIds],
    ] as const) {
      // Eliminated and foreign records are never returned.
      const found = await source.readByKeys(set, ids, [
        'active',
        'archived',
        'trashed',
      ]);
      if (found.length !== ids.length) return false;
    }
    return true;
  }
}

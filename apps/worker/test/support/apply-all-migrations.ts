import { readdir, readFile } from 'node:fs/promises';

import type { createPrismaClient } from '@seshat/database';

const folder = new URL(
  '../../../../packages/database/prisma/migrations/',
  import.meta.url,
);

/** Runs, in order, the migrations whose name `accepts` lets through. */
export async function applyMigrations(
  client: ReturnType<typeof createPrismaClient>,
  accepts: (name: string) => boolean,
): Promise<void> {
  for (const name of (await readdir(folder)).sort()) {
    if (!/^\d/u.test(name) || !accepts(name)) continue;
    await client.$executeRawUnsafe(
      await readFile(new URL(`${name}/migration.sql`, folder), 'utf8'),
    );
  }
}

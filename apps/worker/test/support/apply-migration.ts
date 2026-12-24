import { readFile } from 'node:fs/promises';

import type { createPrismaClient } from '@seshat/database';

/** Runs one migration; a statement ends with `;` at the end of a line. */
export async function applyMigration(
  client: ReturnType<typeof createPrismaClient>,
  name: string,
): Promise<void> {
  const migration = await readFile(
    new URL(
      `../../../../packages/database/prisma/migrations/${name}/migration.sql`,
      import.meta.url,
    ),
    'utf8',
  );
  // A function body keeps its own semicolons between the `$$` marks.
  const statements = migration.match(/(?:\$\$[\s\S]*?\$\$|[^;])+;/gu) ?? [];
  for (const statement of statements) await client.$executeRawUnsafe(statement);
}

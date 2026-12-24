import { readFile } from 'node:fs/promises';

import type { createPrismaClient } from '@seshat/database';

/** Runs one migration, without its comment lines, statement by statement. */
export async function applyMigration(
  client: ReturnType<typeof createPrismaClient>,
  name: string,
): Promise<void> {
  const text = await readFile(
    new URL(
      `../../../../packages/database/prisma/migrations/${name}/migration.sql`,
      import.meta.url,
    ),
    'utf8',
  );
  const migration = text.replace(/^\s*--.*$/gmu, '');
  // A function body keeps its own semicolons between the `$$` marks.
  const statements = migration.match(/(?:\$\$[\s\S]*?\$\$|[^;])+;/gu) ?? [];
  for (const statement of statements) await client.$executeRawUnsafe(statement);
}

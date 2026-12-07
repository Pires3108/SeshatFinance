import {
  searchMatchKinds,
  searchRecordLifecycles,
  type OwnedRecordSearchOptions,
  type OwnedRecordSummary,
  type SearchRecordLifecycle,
  type SearchRecordType,
} from '@seshat/application';
import { SEARCH_FOLD_FROM, SEARCH_FOLD_TO } from '@seshat/domain';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';

/** Most rows one module search may return. */
export const MAX_MODULE_SEARCH_ROWS = 51;

/**
 * `translate(normalize(column, NFC), from, to)`: the stored side of
 * foldSearchText(). The column is a trusted SQL fragment; the fold table is
 * bound as parameters.
 */
export function foldedColumn(column: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`translate(normalize(${column}, NFC), ${SEARCH_FOLD_FROM}, ${SEARCH_FOLD_TO})`;
}

type SearchRow = Readonly<{
  id: string;
  title: string;
  subtitle: string | null;
  lifecycle: string;
  account_id: string | null;
  in_trash: boolean;
  rank: number;
}>;

/**
 * Ranks and pages the rows of one module's owner-scoped candidate query.
 * `candidates` must select `id` (uuid), `title`, `subtitle`, `lifecycle`,
 * `account_id` (uuid or NULL), `in_trash` (boolean: the record itself is in its
 * module's trash) and `folded` (see {@link foldedColumn}), already
 * restricted to the owner and to the lifecycles the search may show. The term
 * is a bound parameter compared with `=` and `strpos()`, so `%`, `_` and `\`
 * are literal.
 */
export async function searchOwnedText(
  client: PrismaClient,
  type: SearchRecordType,
  candidates: Prisma.Sql,
  folded: string,
  options: OwnedRecordSearchOptions,
): Promise<readonly OwnedRecordSummary[]> {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > MAX_MODULE_SEARCH_ROWS
  ) {
    throw new RangeError('The search limit is out of range.');
  }
  const after = options.after;
  const position =
    after === null
      ? Prisma.sql`TRUE`
      : after.id === null
        ? Prisma.sql`rank >= ${after.rank}`
        : Prisma.sql`(rank > ${after.rank} OR (rank = ${after.rank} AND id > ${after.id}::uuid))`;
  const rows = await client.$queryRaw<SearchRow[]>`
    WITH candidates AS (${candidates}),
    ranked AS (
      SELECT id, title, subtitle, lifecycle, account_id, in_trash,
        CASE
          WHEN folded = ${folded} THEN 0
          WHEN strpos(folded, ${folded}) = 1 THEN 1
          ELSE 2
        END AS rank
      FROM candidates
      WHERE strpos(folded, ${folded}) > 0
    )
    SELECT id::text AS id, title, subtitle, lifecycle,
      account_id::text AS account_id, in_trash, rank::int AS rank
    FROM ranked
    WHERE ${position}
    ORDER BY rank, id
    LIMIT ${options.limit}
  `;
  return rows.map((row) => ({
    accountId: row.account_id,
    id: row.id,
    inTrash: row.in_trash,
    lifecycle: lifecycleOf(row.lifecycle),
    matchKind: matchKindOf(row.rank),
    subtitle: row.subtitle,
    title: row.title,
    type,
  }));
}

/** Lifecycles listed by default, plus `trashed` when selected. */
export function visibleLifecycles(includeTrash: boolean): Prisma.Sql {
  return includeTrash
    ? Prisma.sql`('active', 'paused', 'inactive', 'archived', 'trashed')`
    : Prisma.sql`('active', 'paused', 'inactive', 'archived')`;
}

function lifecycleOf(value: string): SearchRecordLifecycle {
  const found = searchRecordLifecycles.find((item) => item === value);
  if (found === undefined) throw new Error('Unknown search lifecycle.');
  return found;
}

function matchKindOf(rank: number): OwnedRecordSummary['matchKind'] {
  const kind = searchMatchKinds[rank];
  if (kind === undefined) throw new Error('Unknown search match rank.');
  return kind;
}

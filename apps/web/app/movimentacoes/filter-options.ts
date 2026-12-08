/**
 * Filter options read from the owner's lookups (accounts, categories, ...),
 * shared by the combinable journal (US-069) and the wealth series (US-067).
 */
export type FilterOption = Readonly<{
  id: string;
  name: string;
  depth: number;
}>;
export type NamedRow = Readonly<{
  id: string;
  name: string;
  parent: string | null;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `{ id, name }` rows of a lookup list; malformed rows are skipped. */
export function namedRows(value: unknown): readonly NamedRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row: unknown) => {
    const item = isRecord(row) && isRecord(row.account) ? row.account : row;
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string'
    )
      return [];
    return [
      {
        id: item.id.toLowerCase(),
        name: item.name,
        parent:
          typeof item.parentCategoryId === 'string'
            ? item.parentCategoryId.toLowerCase()
            : null,
      },
    ];
  });
}

function byName(a: FilterOption, b: FilterOption): number {
  return a.name.localeCompare(b.name, 'pt-BR');
}

export function flatOptions(
  rows: readonly NamedRow[],
): readonly FilterOption[] {
  const unique = new Map(
    rows.map((row) => [row.id, { id: row.id, name: row.name, depth: 0 }]),
  );
  return [...unique.values()].sort(byName);
}

/** Categories with each subcategory right after its parent. */
export function categoryTree(
  rows: readonly NamedRow[],
): readonly FilterOption[] {
  const parents = rows
    .filter((row) => row.parent === null)
    .map((row) => ({ id: row.id, name: row.name, depth: 0 }))
    .sort(byName);
  const known = new Set(parents.map((parent) => parent.id));
  const children = (id: string): FilterOption[] =>
    rows
      .filter((row) => row.parent === id)
      .map((row) => ({ id: row.id, name: row.name, depth: 1 }))
      .sort(byName);
  const orphans = rows
    .filter((row) => row.parent !== null && !known.has(row.parent))
    .map((row) => ({ id: row.id, name: row.name, depth: 0 }));
  return [
    ...parents.flatMap((parent) => [parent, ...children(parent.id)]),
    ...orphans.sort(byName),
  ];
}

export async function readJson(
  path: string,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('lookup unavailable');
  return response.json();
}

/** Active and archived accounts, then the category tree. */
export async function loadAccountAndCategoryOptions(
  signal: AbortSignal,
): Promise<
  Readonly<{
    accountId: readonly FilterOption[];
    categoryId: readonly FilterOption[];
  }>
> {
  const [active, archived, categories] = await Promise.all([
    readJson('/api/accounts?lifecycle=active', signal),
    readJson('/api/accounts?lifecycle=archived', signal),
    readJson('/api/categories', signal),
  ]);
  return {
    accountId: flatOptions([...namedRows(active), ...namedRows(archived)]),
    categoryId: categoryTree(namedRows(categories)),
  };
}

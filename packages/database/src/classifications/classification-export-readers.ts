import {
  archivedAtIn,
  idsIn,
  idWindow,
  instant,
  optionalInstant,
  type ExportSetReader,
} from '../exports/export-query.js';

/** A selected category brings its subcategories, as in the journal. */
const categories: ExportSetReader = async (client, query) => {
  const selected = idsIn(query.criteria?.categoryIds);
  const rows = await client.category.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      AND: [
        { id: idWindow(query) },
        archivedAtIn(query.states),
        selected === null
          ? {}
          : { OR: [{ id: selected }, { parentCategoryId: selected }] },
      ],
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: { ...named(row), parent_category_id: row.parentCategoryId },
  }));
};

const tags: ExportSetReader = async (client, query) => {
  const rows = await client.tag.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      AND: [{ id: idWindow(query) }, archivedAtIn(query.states)],
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: named(row),
  }));
};

const costCenters: ExportSetReader = async (client, query) => {
  const rows = await client.costCenter.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      AND: [{ id: idWindow(query) }, archivedAtIn(query.states)],
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: named(row),
  }));
};

function named(
  row: Readonly<{
    id: string;
    name: string;
    archivedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }>,
): Readonly<Record<string, string | null>> {
  return {
    archived_at: optionalInstant(row.archivedAt),
    created_at: instant(row.createdAt),
    id: row.id,
    name: row.name,
    updated_at: instant(row.updatedAt),
  };
}

export const classificationExportReaders = {
  categories,
  cost_centers: costCenters,
  tags,
};

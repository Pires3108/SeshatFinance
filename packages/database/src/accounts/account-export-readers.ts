import {
  idsIn,
  idWindow,
  instant,
  money,
  optionalInstant,
  statesIn,
  type ExportSetReader,
} from '../exports/export-query.js';

const accounts: ExportSetReader = async (client, query) => {
  const selected = idsIn(query.criteria?.accountIds);
  const rows = await client.account.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      AND: [{ id: idWindow(query) }, selected === null ? {} : { id: selected }],
      lifecycle: statesIn(query.states, {
        active: ['active'],
        archived: ['archived'],
        trashed: ['trashed'],
      }),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      agency: row.agency,
      archived_at: optionalInstant(row.archivedAt),
      color: row.color,
      created_at: instant(row.createdAt),
      description: row.description,
      icon: row.icon,
      id: row.id,
      initial_balance: money(row.initialBalanceMinorUnits, row),
      institution: row.institution,
      lifecycle: row.lifecycle,
      name: row.name,
      trashed_at: optionalInstant(row.trashedAt),
      type: row.typeKey,
      updated_at: instant(row.updatedAt),
    },
  }));
};

export const accountExportReaders = { accounts };

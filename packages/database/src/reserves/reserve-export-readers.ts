import {
  idsIn,
  idWindow,
  instant,
  money,
  type ExportSetReader,
} from '../exports/export-query.js';

const accountReserves: ExportSetReader = async (client, query) => {
  const accounts = idsIn(query.criteria?.accountIds);
  const rows = await client.accountReserve.findMany({
    orderBy: { accountId: 'asc' },
    take: query.limit,
    where: {
      AND: [
        { accountId: idWindow(query) },
        accounts === null ? {} : { accountId: accounts },
      ],
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.accountId,
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      amount: money(row.amountMinorUnits, row),
      created_at: instant(row.createdAt),
      updated_at: instant(row.updatedAt),
    },
  }));
};

export const reserveExportReaders = { account_reserves: accountReserves };

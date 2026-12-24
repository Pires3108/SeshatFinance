import {
  idWindow,
  instant,
  type ExportSetReader,
} from '../exports/export-query.js';

/** No row while the holder never changed them: every notice is on (ADR-067). */
const notificationPreferences: ExportSetReader = async (client, query) => {
  const rows = await client.notificationPreferences.findMany({
    take: query.limit,
    where: { AND: [{ ownerId: query.ownerId }, { ownerId: idWindow(query) }] },
  });
  return rows.map((row) => ({
    key: row.ownerId,
    ownerId: row.ownerId,
    values: {
      card_invoice: row.cardInvoice,
      goal: row.goal,
      negative_balance: row.negativeBalance,
      obligation: row.obligation,
      updated_at: instant(row.updatedAt),
    },
  }));
};

export const notificationExportReaders = {
  notification_preferences: notificationPreferences,
};

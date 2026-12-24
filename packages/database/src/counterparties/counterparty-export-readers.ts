import {
  idsIn,
  idWindow,
  instant,
  statesIn,
  type ExportSetReader,
} from '../exports/export-query.js';

/** Eliminated counterparties have no record state, so they never return. */
const counterparties: ExportSetReader = async (client, query) => {
  const selected = idsIn(query.criteria?.counterpartyIds);
  const rows = await client.counterparty.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      AND: [{ id: idWindow(query) }, selected === null ? {} : { id: selected }],
      ownerId: query.ownerId,
      status: statesIn(query.states, {
        active: ['active'],
        archived: ['inactive', 'merged'],
      }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      document_masked: maskDocument(row.document),
      email: row.email,
      id: row.id,
      merged_into_id: row.mergedIntoId,
      name: row.name,
      notes: row.notes,
      phone: row.phone,
      status: row.status,
      type: row.type,
      updated_at: instant(row.updatedAt),
    },
  }));
};

/** RN-056: at most the last two characters, and only of a long document. */
export function maskDocument(document: string | null): string | null {
  if (document === null) return null;
  const characters = Array.from(document.replaceAll(/[^\p{L}\p{N}]/gu, ''));
  return characters.length < 8 ? '***' : `***${characters.slice(-2).join('')}`;
}

export const counterpartyExportReaders = { counterparties };

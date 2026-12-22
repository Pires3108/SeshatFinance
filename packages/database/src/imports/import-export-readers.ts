import type { ExportJson } from '@seshat/application';
import { parseImportMapping } from '@seshat/domain';

import {
  idsIn,
  idWindow,
  instant,
  optionalInstant,
  type ExportSetReader,
} from '../exports/export-query.js';

/**
 * The batch keeps the origin of the imported transactions (INV-032). Its
 * staged rows are a preview outside the ledger and are not exported.
 */
const importBatches: ExportSetReader = async (client, query) => {
  const accounts = idsIn(query.criteria?.accountIds);
  const rows = await client.importBatch.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(accounts === null ? {} : { accountId: accounts }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      confirmed_at: optionalInstant(row.confirmedAt),
      created_at: instant(row.createdAt),
      currency: row.currencyCode,
      discarded_at: optionalInstant(row.discardedAt),
      failure_code: row.failureCode,
      file_name: row.fileName,
      format: row.format,
      id: row.id,
      invalid_rows: row.invalidRows,
      mapping: row.mapping === null ? null : mappingDocument(row.mapping),
      status: row.status,
      total_rows: row.totalRows,
      updated_at: instant(row.updatedAt),
      valid_rows: row.validRows,
    },
  }));
};

const importMappingTemplates: ExportSetReader = async (client, query) => {
  const rows = await client.importMappingTemplate.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: { id: idWindow(query), ownerId: query.ownerId },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      format: row.format,
      id: row.id,
      mapping: mappingDocument(row.columnMap),
      name: row.name,
      updated_at: instant(row.updatedAt),
    },
  }));
};

/** Column positions and reading conventions, never statement values. */
function mappingDocument(value: unknown): ExportJson {
  const mapping = parseImportMapping(value);
  const { columns } = mapping;
  return {
    columns: {
      amount: columns.amount ?? null,
      counterparty: columns.counterparty ?? null,
      credit: columns.credit ?? null,
      date: columns.date,
      debit: columns.debit ?? null,
      description: columns.description,
      external_id: columns.externalId ?? null,
      kind: columns.kind ?? null,
    },
    date_format: mapping.dateFormat,
    decimal_convention: mapping.decimalConvention,
    header_row: mapping.headerRow,
    sheet: mapping.sheet ?? null,
    version: mapping.version,
  };
}

export const importExportReaders = {
  import_batches: importBatches,
  import_mapping_templates: importMappingTemplates,
};

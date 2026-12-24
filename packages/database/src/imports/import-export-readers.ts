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
      file_name: maskFileName(row.fileName),
      format: row.format,
      id: row.id,
      invalid_rows: row.invalidRows,
      mapping: row.mapping === null ? null : mappingDocument(row.mapping),
      reversed_at: optionalInstant(row.reversedAt),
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

const DIGIT_RUN = /\p{Nd}(?:[^\p{L}\p{N}]*\p{Nd}){4,}/gu;
const CALENDAR_DATE =
  /^(?:\d{4}[-._](?:0[1-9]|1[0-2])[-._](?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|[12]\d|3[01])[-._](?:0[1-9]|1[0-2])[-._]\d{4})$/u;

/**
 * Banks put account and card numbers in the name of a statement, so a run of
 * five digits or more becomes `***`, whatever separates them except letters.
 * Only a date with separators is kept.
 */
export function maskFileName(name: string): string {
  return name.replaceAll(DIGIT_RUN, (digits) =>
    CALENDAR_DATE.test(digits) ? digits : '***',
  );
}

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

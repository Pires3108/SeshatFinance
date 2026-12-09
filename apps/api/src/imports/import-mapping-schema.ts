import {
  IMPORT_MAPPING_MAX_COLUMNS,
  IMPORT_MAPPING_MAX_HEADER_ROW,
  importMappingColumnKeys,
  importMappingDateFormats,
  importMappingDecimalConventions,
  parseImportMapping,
  type ImportMapping,
} from '@seshat/domain';
import type { SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';

const columnIndex = z
  .number()
  .int()
  .min(0)
  .max(IMPORT_MAPPING_MAX_COLUMNS - 1);

/**
 * Column mapping v1 (US-073): 0-based column indexes, 1-based header row.
 * It never carries statement values. The domain re-validates the forms.
 */
export const importMappingSchema = z
  .strictObject({
    columns: z.strictObject({
      amount: columnIndex.optional(),
      counterparty: columnIndex.optional(),
      credit: columnIndex.optional(),
      date: columnIndex,
      debit: columnIndex.optional(),
      description: columnIndex,
      externalId: columnIndex.optional(),
      kind: columnIndex.optional(),
    }),
    dateFormat: z.enum(importMappingDateFormats),
    decimalConvention: z.enum(importMappingDecimalConventions),
    headerRow: z.number().int().min(1).max(IMPORT_MAPPING_MAX_HEADER_ROW),
    sheet: z.string().trim().min(1).max(100).optional(),
    version: z.literal(1),
  })
  .transform((value, context): ImportMapping => {
    try {
      return parseImportMapping(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid column mapping.' });
      return z.NEVER;
    }
  });

/** The mapping sent as a JSON string in a multipart field. */
export const importMappingFieldSchema = z
  .string()
  .max(2048)
  .transform((text, context): unknown => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      context.addIssue({ code: 'custom', message: 'Mapping is not JSON.' });
      return z.NEVER;
    }
  })
  .pipe(importMappingSchema);

const indexSchema: SchemaObject = {
  maximum: IMPORT_MAPPING_MAX_COLUMNS - 1,
  minimum: 0,
  type: 'integer',
};

export const importMappingOpenApiSchema: SchemaObject = {
  description:
    'Column mapping v1: 0-based column indexes and a 1-based header row. Map either amount or both debit and credit; each column once.',
  properties: {
    columns: {
      properties: Object.fromEntries(
        importMappingColumnKeys.map((key) => [key, indexSchema]),
      ),
      required: ['date', 'description'],
      type: 'object',
    },
    dateFormat: { enum: [...importMappingDateFormats], type: 'string' },
    decimalConvention: {
      enum: [...importMappingDecimalConventions],
      type: 'string',
    },
    headerRow: {
      maximum: IMPORT_MAPPING_MAX_HEADER_ROW,
      minimum: 1,
      type: 'integer',
    },
    sheet: {
      description: 'XLSX sheet name; the first sheet when absent.',
      maxLength: 100,
      type: 'string',
    },
    version: { enum: [1], type: 'integer' },
  },
  required: [
    'version',
    'headerRow',
    'columns',
    'decimalConvention',
    'dateFormat',
  ],
  type: 'object',
};

/** The mapping as returned in responses, with keys in canonical order. */
export function mappingResponse(mapping: ImportMapping): ImportMapping {
  return {
    columns: { ...mapping.columns },
    dateFormat: mapping.dateFormat,
    decimalConvention: mapping.decimalConvention,
    headerRow: mapping.headerRow,
    ...(mapping.sheet === undefined ? {} : { sheet: mapping.sheet }),
    version: mapping.version,
  };
}

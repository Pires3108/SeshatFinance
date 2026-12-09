import type { paths } from '@seshat/contracts';

type Json<T> = T extends {
  responses: { 200: { content: { 'application/json': infer B } } };
}
  ? B
  : never;

export type ImportInspection = Json<paths['/api/v1/imports/inspect']['post']>;
export type ImportBatch =
  paths['/api/v1/imports']['post']['responses'][201]['content']['application/json'];
export type ImportBatchDetails = Json<
  paths['/api/v1/imports/{batchId}']['get']
>;
export type ImportRow = ImportBatchDetails['rows']['items'][number];
export type ImportRowError = ImportRow['errors'][number];
export type ImportMapping = NonNullable<ImportBatch['mapping']>;
export type ImportFormat = ImportBatch['format'];
export type ImportFailureCode = NonNullable<ImportBatch['failureCode']>;
export type ImportStatus = ImportBatch['status'];
export type ImportMappingTemplate = Json<
  paths['/api/v1/import-mapping-templates']['get']
>['items'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

const formats = new Set(['ofx', 'csv', 'json', 'xlsx']);
const statuses = new Set([
  'received',
  'validating',
  'preview',
  'confirmed',
  'failed',
  'discarded',
]);
const DECIMAL = /^\d+(?:\.\d+)?$/u;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function isInspection(value: unknown): value is ImportInspection {
  return (
    isRecord(value) &&
    typeof value.format === 'string' &&
    formats.has(value.format) &&
    typeof value.mappingApplicable === 'boolean' &&
    Array.isArray(value.sheets) &&
    value.sheets.every(
      (sheet) =>
        isRecord(sheet) &&
        typeof sheet.name === 'string' &&
        isStringArray(sheet.columns) &&
        Array.isArray(sheet.sampleRows) &&
        sheet.sampleRows.every(isStringArray),
    ) &&
    (value.suggestedMapping === null || isRecord(value.suggestedMapping)) &&
    (value.failureCode === null || typeof value.failureCode === 'string')
  );
}

export function isBatch(value: unknown): value is ImportBatch {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.status === 'string' &&
    statuses.has(value.status) &&
    typeof value.format === 'string' &&
    formats.has(value.format) &&
    typeof value.fileName === 'string' &&
    typeof value.currencyCode === 'string' &&
    /^[A-Z]{3}$/u.test(value.currencyCode) &&
    typeof value.currencyMinorUnitScale === 'number' &&
    isRecord(value.totals) &&
    typeof value.totals.rows === 'number' &&
    typeof value.totals.valid === 'number' &&
    typeof value.totals.invalid === 'number'
  );
}

function isRow(value: unknown): value is ImportRow {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.rowNumber === 'number' &&
    (value.amount === null ||
      (typeof value.amount === 'string' && DECIMAL.test(value.amount))) &&
    (value.occurredOn === null ||
      (typeof value.occurredOn === 'string' &&
        CIVIL_DATE.test(value.occurredOn))) &&
    (value.kind === null ||
      value.kind === 'income' ||
      value.kind === 'expense') &&
    (value.description === null || typeof value.description === 'string') &&
    (value.externalId === null || typeof value.externalId === 'string') &&
    (value.counterpartyName === null ||
      typeof value.counterpartyName === 'string') &&
    Array.isArray(value.errors) &&
    value.errors.every(
      (error) =>
        isRecord(error) &&
        typeof error.code === 'string' &&
        typeof error.field === 'string' &&
        typeof error.action === 'string',
    )
  );
}

export function isBatchDetails(value: unknown): value is ImportBatchDetails {
  return (
    isRecord(value) &&
    isBatch(value.batch) &&
    isRecord(value.rows) &&
    typeof value.rows.totalCount === 'number' &&
    Array.isArray(value.rows.items) &&
    value.rows.items.every(isRow)
  );
}

export function isTemplate(value: unknown): value is ImportMappingTemplate {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    (value.format === 'csv' || value.format === 'xlsx') &&
    isRecord(value.mapping)
  );
}

export function isTemplateList(
  value: unknown,
): value is Readonly<{ items: readonly ImportMappingTemplate[] }> {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(isTemplate)
  );
}

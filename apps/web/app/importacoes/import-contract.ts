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
/** One page of the import history (US-080). */
export type ImportBatchPage = Json<paths['/api/v1/imports']['get']>;
export type ImportRow = ImportBatchDetails['rows']['items'][number];
export type ImportSummary = ImportBatchDetails['summary'];
export type ImportEffect = ImportSummary['effects'][number];
/** Answer to an edit, exclude or include: the new batch version and totals. */
export type ImportRowReview = Json<
  paths['/api/v1/imports/{batchId}/rows/{rowId}']['put']
>;
export type ImportRowEdit = NonNullable<
  paths['/api/v1/imports/{batchId}/rows/{rowId}']['put']['requestBody']
>['content']['application/json'];
export type ImportConfirmation = Json<
  paths['/api/v1/imports/{batchId}/confirm']['post']
>;
/** The API sends the same batch here; its contract still omits the PDF fields. */
type WithBatch<T> = Omit<T, 'batch'> & Readonly<{ batch: ImportBatch }>;
/** What reversing a confirmed batch would withdraw (US-080). */
export type ImportReversalImpact = WithBatch<
  Json<paths['/api/v1/imports/{batchId}/reversal-impact']['get']>
>;
export type ImportReversalDependency =
  ImportReversalImpact['dependencies']['items'][number];
export type ImportReversalDependencyKind = ImportReversalDependency['kind'];
export type ImportReversal = WithBatch<
  Json<paths['/api/v1/imports/{batchId}/reverse']['post']>
>;
export type ImportRowError = ImportRow['errors'][number];
/** Duplicate suspicion of a staged row (US-075); null when none. */
export type ImportRowDuplicate = NonNullable<ImportRow['duplicate']>;
export type ImportDuplicateDecision = NonNullable<
  ImportRowDuplicate['decision']
>;
export type ImportDuplicateMatchField =
  ImportRowDuplicate['evidence']['matchedFields'][number];
export type ImportDuplicateCandidate =
  ImportRowDuplicate['evidence']['candidate'];
export type ImportDuplicateCounts = ImportSummary['duplicates'];
export type ImportDuplicateDecisionBody = NonNullable<
  paths['/api/v1/imports/{batchId}/rows/{rowId}/duplicate-decision']['post']['requestBody']
>['content']['application/json'];
export type ImportMapping = NonNullable<ImportBatch['mapping']>;
export type ImportFormat = ImportBatch['format'];
/** Pages of a PDF statement and the ones to check (US-077). */
export type ImportDocument = NonNullable<ImportBatch['document']>;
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

const formats = new Set(['ofx', 'csv', 'json', 'xlsx', 'pdf']);
const statuses = new Set([
  'received',
  'validating',
  'preview',
  'confirmed',
  'reversed',
  'failed',
  'discarded',
]);
const DECIMAL = /^\d+(?:\.\d+)?$/u;
const SIGNED_DECIMAL = /^-?\d+(?:\.\d+)?$/u;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const CURRENCY = /^[A-Z]{3}$/u;
const decisions = new Set(['keep_existing', 'import_new', 'keep_both']);
const matchFields = new Set([
  'externalId',
  'occurredOn',
  'kind',
  'amount',
  'currency',
  'description',
  'counterpartyName',
]);

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isCandidate(value: unknown): value is ImportDuplicateCandidate {
  return (
    isRecord(value) &&
    (value.kind === 'transaction' || value.kind === 'staged_row') &&
    isNullableString(value.id) &&
    (value.rowNumber === null || isCount(value.rowNumber)) &&
    (value.occurredOn === null ||
      (typeof value.occurredOn === 'string' &&
        CIVIL_DATE.test(value.occurredOn))) &&
    (value.entryKind === null ||
      value.entryKind === 'income' ||
      value.entryKind === 'expense') &&
    (value.amount === null ||
      (typeof value.amount === 'string' && DECIMAL.test(value.amount))) &&
    typeof value.currencyCode === 'string' &&
    CURRENCY.test(value.currencyCode) &&
    isNullableString(value.description) &&
    isNullableString(value.counterpartyName)
  );
}

/** The reason saved with the decision, when the API sends it. */
export function savedDecisionReason(
  duplicate: ImportRowDuplicate,
): string | null {
  const reason = (duplicate as Readonly<{ reason?: unknown }>).reason;
  return typeof reason === 'string' && reason.trim().length > 0 ? reason : null;
}

function isDuplicate(value: unknown): value is ImportRowDuplicate {
  return (
    isRecord(value) &&
    (value.status === 'exact' || value.status === 'suspected') &&
    (value.decision === null ||
      (typeof value.decision === 'string' && decisions.has(value.decision))) &&
    isNullableString(value.decidedAt) &&
    // The stored reason is being added to the contract: absent, null or text.
    (value.reason === undefined || isNullableString(value.reason)) &&
    isRecord(value.evidence) &&
    typeof value.evidence.ruleVersion === 'number' &&
    Array.isArray(value.evidence.matchedFields) &&
    value.evidence.matchedFields.every(
      (field) => typeof field === 'string' && matchFields.has(field),
    ) &&
    isCandidate(value.evidence.candidate)
  );
}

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

const noticeReasons = new Set([
  'unreadable',
  'no_rows',
  'images',
  'slanted_text',
]);
const lineNoticeReasons = new Set(['summary_lines', 'unmatched_lines']);
const confidences = new Set(['high', 'medium', 'low']);

function isDocument(value: unknown): value is ImportDocument {
  return (
    isRecord(value) &&
    isCount(value.pageCount) &&
    Array.isArray(value.notices) &&
    value.notices.every(
      (notice) =>
        isRecord(notice) &&
        isCount(notice.page) &&
        typeof notice.reason === 'string' &&
        (noticeReasons.has(notice.reason) ||
          (lineNoticeReasons.has(notice.reason) &&
            Array.isArray(notice.lines) &&
            notice.lines.every(isCount))),
    )
  );
}

function isExtraction(
  value: unknown,
): value is NonNullable<ImportRow['extraction']> {
  return (
    isRecord(value) &&
    isCount(value.page) &&
    typeof value.confidence === 'string' &&
    confidences.has(value.confidence)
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
    typeof value.totals.invalid === 'number' &&
    typeof value.version === 'number' &&
    (value.confirmedAt === null || typeof value.confirmedAt === 'string') &&
    (value.reversedAt === null || typeof value.reversedAt === 'string') &&
    typeof value.accountId === 'string' &&
    typeof value.createdAt === 'string' &&
    isNullableString(value.discardedAt) &&
    (value.document === null || isDocument(value.document))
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
    typeof value.excluded === 'boolean' &&
    typeof value.edited === 'boolean' &&
    (value.duplicate === null || isDuplicate(value.duplicate)) &&
    (value.extraction === null || isExtraction(value.extraction)) &&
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

function isEffect(value: unknown): value is ImportEffect {
  return (
    isRecord(value) &&
    typeof value.accountId === 'string' &&
    typeof value.currencyCode === 'string' &&
    /^[A-Z]{3}$/u.test(value.currencyCode) &&
    typeof value.currencyMinorUnitScale === 'number' &&
    typeof value.income === 'string' &&
    DECIMAL.test(value.income) &&
    typeof value.expense === 'string' &&
    DECIMAL.test(value.expense) &&
    typeof value.net === 'string' &&
    SIGNED_DECIMAL.test(value.net)
  );
}

export function isSummary(value: unknown): value is ImportSummary {
  return (
    isRecord(value) &&
    typeof value.rows === 'number' &&
    typeof value.valid === 'number' &&
    typeof value.invalid === 'number' &&
    typeof value.excluded === 'number' &&
    isRecord(value.duplicates) &&
    isCount(value.duplicates.exact) &&
    isCount(value.duplicates.suspected) &&
    isCount(value.duplicates.undecided) &&
    isCount(value.duplicates.keptExisting) &&
    Array.isArray(value.effects) &&
    value.effects.every(isEffect)
  );
}

export function isRowReview(value: unknown): value is ImportRowReview {
  return (
    isRecord(value) &&
    isBatch(value.batch) &&
    isRow(value.row) &&
    isSummary(value.summary)
  );
}

export function isConfirmation(value: unknown): value is ImportConfirmation {
  return (
    isRecord(value) &&
    isBatch(value.batch) &&
    isCount(value.importedCount) &&
    isCount(value.skippedCount)
  );
}

export function isBatchPage(value: unknown): value is ImportBatchPage {
  return (
    isRecord(value) &&
    isCount(value.totalCount) &&
    Array.isArray(value.items) &&
    value.items.every(isBatch)
  );
}

const dependencyKinds: ReadonlySet<string> =
  new Set<ImportReversalDependencyKind>([
    'reconciliation',
    'transfer',
    'refund',
    'card-settlement',
    'goal-contribution',
    'investment-event',
    'forecast-realization',
  ]);

function isReversalDependency(
  value: unknown,
): value is ImportReversalDependency {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    dependencyKinds.has(value.kind) &&
    typeof value.resourceId === 'string' &&
    (value.dependentEntry === null ||
      (isRecord(value.dependentEntry) &&
        typeof value.dependentEntry.id === 'string' &&
        typeof value.dependentEntry.occurredOn === 'string' &&
        CIVIL_DATE.test(value.dependentEntry.occurredOn))) &&
    (value.entry === null ||
      (isRecord(value.entry) &&
        typeof value.entry.id === 'string' &&
        isNullableString(value.entry.description) &&
        typeof value.entry.occurredOn === 'string' &&
        CIVIL_DATE.test(value.entry.occurredOn)))
  );
}

export function isReversalImpact(
  value: unknown,
): value is ImportReversalImpact {
  return (
    isRecord(value) &&
    isBatch(value.batch) &&
    typeof value.reversible === 'boolean' &&
    isRecord(value.entries) &&
    isCount(value.entries.totalCount) &&
    isCount(value.entries.toReverse) &&
    isCount(value.entries.editedCount) &&
    isCount(value.entries.active) &&
    isCount(value.entries.archived) &&
    isCount(value.entries.trashed) &&
    isCount(value.entries.eliminated) &&
    isRecord(value.dependencies) &&
    isCount(value.dependencies.totalCount) &&
    Array.isArray(value.dependencies.items) &&
    value.dependencies.items.every(isReversalDependency)
  );
}

export function isReversal(value: unknown): value is ImportReversal {
  return (
    isRecord(value) &&
    isBatch(value.batch) &&
    value.batch.status === 'reversed' &&
    isCount(value.reversedCount) &&
    isCount(value.alreadyEliminatedCount)
  );
}

export function isBatchDetails(value: unknown): value is ImportBatchDetails {
  return (
    isRecord(value) &&
    isBatch(value.batch) &&
    isSummary(value.summary) &&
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

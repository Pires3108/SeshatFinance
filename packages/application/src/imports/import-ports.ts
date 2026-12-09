import type {
  Currency,
  FinancialAuditEvent,
  ImportBatch,
  ImportFormat,
  ImportMapping,
  ImportMappingTemplate,
  RawStatementRow,
  StagedRowSnapshot,
  Transaction,
} from '@seshat/domain';

import type { IdempotencyRequest } from '../ports/idempotency.js';

/** Why the uploaded file was refused before any batch was recorded. */
export type ImportFileRejection =
  | 'empty_file'
  | 'unsupported_extension'
  | 'format_mismatch'
  | 'signature_mismatch'
  | 'binary_content'
  | 'macro_enabled'
  | 'unsafe_archive';

export type ImportFileInspection =
  | Readonly<{ ok: true; format: ImportFormat }>
  | Readonly<{ ok: false; reason: ImportFileRejection }>;

/**
 * Checks extension, declared format and real content type (RNF-030). The
 * bytes stay in memory and are never persisted (ADR-051).
 */
export interface ImportFileInspector {
  inspect(
    input: Readonly<{
      bytes: Uint8Array;
      fileName: string;
      declaredFormat?: ImportFormat | undefined;
    }>,
  ): ImportFileInspection;
}

/**
 * Why a parser produced no rows. `unknown_columns`: no known header (US-073
 * adds mapping); `unsupported_version`: a versioned format with an unknown
 * version; `unsafe_content`: a construct refused for safety (DOCTYPE,
 * ENTITY, external references).
 */
export type StatementParseFailure =
  | 'unreadable_content'
  | 'unrecognized_layout'
  | 'unknown_columns'
  | 'unsupported_version'
  | 'unsafe_content'
  | 'no_rows'
  | 'too_many_rows';

export type StatementParseResult =
  | Readonly<{ ok: true; rows: readonly RawStatementRow[] }>
  | Readonly<{ ok: false; reason: StatementParseFailure }>;

export type StatementParseInput = Readonly<{
  bytes: Uint8Array;
  maxRows: number;
  /** Column mapping for tabular formats; OFX and JSON ignore it. */
  mapping?: ImportMapping | null | undefined;
}>;

/** One sheet as shown before mapping: labels and a few sample rows. */
export type StatementSheetPreview = Readonly<{
  name: string;
  /** Labels of the first row (1-based header row 1). */
  columns: readonly string[];
  /** Up to 5 rows after the first, as text. */
  sampleRows: readonly (readonly string[])[];
}>;

export type StatementPreviewResult =
  | Readonly<{
      ok: true;
      sheets: readonly StatementSheetPreview[];
      /** From the known header aliases; null when none match. */
      suggestedMapping: ImportMapping | null;
    }>
  | Readonly<{ ok: false; reason: StatementParseFailure }>;

/** Reads one format into raw rows; never evaluates cell content. */
export interface StatementParser {
  readonly format: ImportFormat;
  parse(input: StatementParseInput): StatementParseResult;
  /** Tabular formats only: the sheets and a suggested mapping. */
  preview?(input: Readonly<{ bytes: Uint8Array }>): StatementPreviewResult;
}

/** SHA-256 of the uploaded bytes, as lowercase hex (idempotency only). */
export interface ContentDigest {
  sha256Hex(bytes: Uint8Array): string;
}

/** Currency of an active account owned by the holder, or null. */
export interface ImportAccountDirectory {
  activeAccountCurrency(
    ownerId: string,
    accountId: string,
  ): Promise<Currency | null>;
}

/**
 * A staged row as reviewed (US-074). The snapshot holds the effective
 * values: the edited ones once `editedAt` is set, the staged ones before.
 * An excluded row is kept in the batch but never confirmed.
 */
export type StagedRowRecord = StagedRowSnapshot &
  Readonly<{ id: string; excluded: boolean; editedAt: Date | null }>;

/** Counters and minor-unit sums of a batch staging (US-074). */
export type ImportStagingCounts = Readonly<{
  rows: number;
  /** Included rows without errors. */
  valid: number;
  /** Included rows with errors. */
  invalid: number;
  excluded: number;
  /** Sums of included valid rows, unsigned, in the batch currency. */
  incomeMinorUnits: bigint;
  expenseMinorUnits: bigint;
}>;

/** An entry created by a confirmation, with its file identifier. */
export type ImportedTransaction = Readonly<{
  transaction: Transaction;
  externalId: string | null;
}>;

/** Everything one confirmation writes, all or nothing (US-074). */
export type ImportConfirmationWrite = Readonly<{
  /** Already confirmed; saved only if the stored version still matches. */
  batch: ImportBatch;
  expectedVersion: number;
  transactions: readonly ImportedTransaction[];
  auditEvents: readonly FinancialAuditEvent[];
}>;

export type ImportStagedRowPage = Readonly<{
  rows: readonly StagedRowRecord[];
  totalCount: number;
}>;

export interface ImportBatchRepository {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  /**
   * Claims the key and inserts the batch, all its staged rows and the stored
   * response in one transaction; returns the stored response on a replay.
   */
  stageAtomically(
    request: IdempotencyRequest,
    batch: ImportBatch,
    rows: readonly StagedRowRecord[],
    serialize: (batch: ImportBatch) => string,
  ): Promise<string>;
  findByIdForOwner(id: string, ownerId: string): Promise<ImportBatch | null>;
  listForOwner(
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<Readonly<{ batches: readonly ImportBatch[]; totalCount: number }>>;
  listRowsForOwner(
    batchId: string,
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<ImportStagedRowPage>;
  /**
   * Saves a discarded batch and deletes its staged rows when the stored
   * version still matches; false when another request changed it first.
   */
  saveDiscarded(batch: ImportBatch, expectedVersion: number): Promise<boolean>;
  /** Unconfirmed, undiscarded batches unchanged since the cutoff. */
  findStale(cutoff: Date, limit: number): Promise<readonly ImportBatch[]>;
  findRowForOwner(
    batchId: string,
    rowId: string,
    ownerId: string,
  ): Promise<StagedRowRecord | null>;
  /** Every staged row, by row number (at most IMPORT_MAX_ROWS). */
  listAllRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<readonly StagedRowRecord[]>;
  /**
   * Saves a revised batch (new version and totals) and one reviewed row
   * when the batch is still in preview at the expected version; false when
   * another request changed it first. Never touches transactions (INV-030).
   */
  saveReviewedRow(
    batch: ImportBatch,
    expectedVersion: number,
    row: StagedRowRecord,
  ): Promise<boolean>;
  summarizeRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<ImportStagingCounts>;
  /**
   * Claims the key, then in one transaction moves the batch from preview at
   * the expected version to confirmed, inserts the entries linked to the
   * batch (INV-032), their audit events and the stored response. Returns
   * the stored response on a replay; throws ImportBatchConflictError when
   * the batch changed, so nothing is written.
   */
  confirmImportAtomically(
    request: IdempotencyRequest,
    write: ImportConfirmationWrite,
    serialize: () => string,
  ): Promise<string>;
}

export type MappingTemplateWrite = 'saved' | 'conflict' | 'duplicate_name';

/** Saved column mappings, always scoped to their owner (RF-076). */
export interface ImportMappingTemplateRepository {
  insert(template: ImportMappingTemplate): Promise<'saved' | 'duplicate_name'>;
  findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportMappingTemplate | null>;
  listForOwner(ownerId: string): Promise<readonly ImportMappingTemplate[]>;
  save(
    template: ImportMappingTemplate,
    expectedVersion: number,
  ): Promise<MappingTemplateWrite>;
  deleteForOwner(id: string, ownerId: string): Promise<boolean>;
}

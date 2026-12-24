import type {
  Currency,
  DuplicateProbeRow,
  DuplicateTransactionRecord,
  FinancialAuditEvent,
  ImportBankTemplateReading,
  ImportBatch,
  ImportDocumentReading,
  ImportFormat,
  ImportMapping,
  ImportMappingTemplate,
  RawStatementRow,
  StagedRowDuplicate,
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
 * ENTITY, external references). PDF only (US-077): `password_protected`;
 * `no_extractable_text`: no page has text, so only OCR could read it
 * (US-078); `resource_limit_exceeded`: time, memory, pages or objects.
 */
export type StatementParseFailure =
  | 'unreadable_content'
  | 'unrecognized_layout'
  | 'unknown_columns'
  | 'unsupported_version'
  | 'unsafe_content'
  | 'no_rows'
  | 'too_many_rows'
  | 'password_protected'
  | 'no_extractable_text'
  | 'resource_limit_exceeded';

export type StatementParseResult =
  | Readonly<{
      ok: true;
      rows: readonly RawStatementRow[];
      /** Pages read and pages the holder must check (PDF only). */
      document?: ImportDocumentReading;
      /** The bank template found in the file (US-079), used or not. */
      bankTemplate?: ImportBankTemplateReading;
    }>
  | Readonly<{
      ok: false;
      reason: StatementParseFailure;
      bankTemplate?: ImportBankTemplateReading;
    }>;

export type StatementParseInput = Readonly<{
  bytes: Uint8Array;
  maxRows: number;
  /** Column mapping for tabular formats; OFX and JSON ignore it. */
  mapping?: ImportMapping | null | undefined;
  /** `none`: the holder refused the bank template (US-079). */
  bankTemplate?: ImportBankTemplateChoice | undefined;
}>;

export const importBankTemplateChoices = ['auto', 'none'] as const;
export type ImportBankTemplateChoice =
  (typeof importBankTemplateChoices)[number];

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
      /** What an upload without a mapping would use (US-079). */
      bankTemplate?: ImportBankTemplateReading;
    }>
  | Readonly<{ ok: false; reason: StatementParseFailure }>;

/**
 * Too many files are being read, or the holder already has one being read;
 * the same upload can be sent again.
 */
export class StatementReaderBusyError extends Error {
  public constructor() {
    super('Too many statement files are being read.');
    this.name = 'StatementReaderBusyError';
  }
}

/** Reads one format into raw rows; never evaluates cell content. */
export interface StatementParser {
  readonly format: ImportFormat;
  /** Asynchronous when the file is read outside the request thread. */
  parse(
    input: StatementParseInput,
  ): StatementParseResult | Promise<StatementParseResult>;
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
  /** Whether the owned account is of the credit card type (US-079). */
  isCardAccount(ownerId: string, accountId: string): Promise<boolean>;
}

/**
 * A staged row as reviewed (US-074). The snapshot holds the effective
 * values: the edited ones once `editedAt` is set, the staged ones before.
 * An excluded row is kept in the batch but never confirmed.
 */
export type StagedRowRecord = StagedRowSnapshot &
  Readonly<{
    id: string;
    excluded: boolean;
    editedAt: Date | null;
    /** Duplicate suspicion and decision (US-075); absent or null when none. */
    duplicate?: StagedRowDuplicate | null;
  }>;

/** A row whose duplicate state changes, with its new state (US-075). */
export type ImportDuplicateRevision = Readonly<{
  rowId: string;
  rowNumber: number;
  duplicate: StagedRowDuplicate | null;
}>;

/**
 * Rerun of the duplicate rule inside the confirmation transaction (US-075):
 * `revise` returns the included rows whose stored evidence no longer holds;
 * any revision makes the repository throw ImportDuplicatesChangedError.
 */
export type ImportDuplicateRevalidation = Readonly<{
  accountId: string;
  probes: readonly DuplicateProbeRow[];
  revise(
    candidates: readonly DuplicateTransactionRecord[],
  ): readonly ImportDuplicateRevision[];
}>;

/** Counters and minor-unit sums of a batch staging (US-074). */
export type ImportStagingCounts = Readonly<{
  rows: number;
  /** Included rows without errors. */
  valid: number;
  /** Included rows with errors. */
  invalid: number;
  excluded: number;
  /**
   * Sums of included valid rows a confirmation records (rows kept as the
   * existing entry are left out), unsigned, in the batch currency.
   */
  incomeMinorUnits: bigint;
  expenseMinorUnits: bigint;
  /** Included rows by duplicate status, undecided ones and skipped ones. */
  exactDuplicates: number;
  suspectedDuplicates: number;
  undecidedDuplicates: number;
  keptExisting: number;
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
  /** Checked after the batch row is locked; absent in older callers. */
  duplicateRevalidation?: ImportDuplicateRevalidation;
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
    /** Other rows whose duplicate state changed with this review (US-075). */
    duplicates?: readonly ImportDuplicateRevision[],
  ): Promise<boolean>;
  /**
   * Saves a revised batch and new duplicate states when the batch is still
   * in preview at the expected version; false otherwise (US-075).
   */
  saveDuplicateRevisions(
    batch: ImportBatch,
    expectedVersion: number,
    revisions: readonly ImportDuplicateRevision[],
  ): Promise<boolean>;
  /**
   * Entries of one owned account that could duplicate the rows: same
   * external id, or same civil date and amount. Never another owner's
   * entries; trashed entries are left out (US-075).
   */
  findDuplicateCandidates(
    ownerId: string,
    accountId: string,
    rows: readonly DuplicateProbeRow[],
  ): Promise<readonly DuplicateTransactionRecord[]>;
  summarizeRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<ImportStagingCounts>;
  /**
   * Claims the key, then in one transaction moves the batch from preview at
   * the expected version to confirmed, inserts the entries linked to the
   * batch (INV-032), their audit events and the stored response. Returns
   * the stored response on a replay; throws ImportBatchConflictError when
   * the batch changed, and ImportDuplicatesChangedError when the duplicate
   * revalidation finds changes, so nothing is written.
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

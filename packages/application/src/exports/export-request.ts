import type { IdempotencyRequest } from '../ports/idempotency.js';
import { defineJob, jobIdentifier } from '../jobs/job-definition.js';
import type { NewJob } from '../jobs/job-queue.js';
import type { ExportFormat } from './export-formats.js';
import type {
  ExportSelection,
  ExportSelectionInput,
} from './export-selection.js';

/** How long a finished file can be downloaded (US-085). */
export const EXPORT_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** An export not finished by then has failed, even if its worker died. */
export const EXPORT_DEADLINE_MS = 2 * 60 * 60 * 1000;
/** Waiting for a connection plus the longest snapshot (ADR-060). */
export const EXPORT_SNAPSHOT_LIMIT_MS = 615_000;
/** A download link works for this long, and never after the file expires. */
export const EXPORT_LINK_LIFETIME_MS = 60 * 1000;
/** Rows of finished exports, without their files, are kept this long. */
export const EXPORT_HISTORY_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_LISTED_EXPORTS = 20;

export type ExportLimits = Readonly<{
  /** Queued or running exports of one holder. */
  activePerOwner: number;
  /** Finished files of one holder that did not expire yet. */
  filesPerOwner: number;
  /** Queued or running exports of everyone. */
  activeOverall: number;
}>;

export const defaultExportLimits: ExportLimits = {
  activeOverall: 10,
  activePerOwner: 1,
  filesPerOwner: 5,
};

/** The payload carries only the export id: the scope stays in its table. */
export const exportGenerationJob = defineJob({
  deadlineMs: EXPORT_DEADLINE_MS,
  fields: { exportId: jobIdentifier() },
  kind: 'export.generate',
  maxAttempts: 3,
  timeoutMs: 12 * 60 * 1000,
  transactionTimeoutMs: EXPORT_SNAPSHOT_LIMIT_MS,
});

export const exportStatuses = [
  'queued',
  'running',
  'done',
  'failed',
  'expired',
] as const;
export type ExportStatus = (typeof exportStatuses)[number];

export const exportFailureCodes = [
  'access_revoked',
  'file_too_large',
  'file_unavailable',
  'format_limit',
  'generation_failed',
  'timed_out',
  'too_many_records',
] as const;
export type ExportFailureCode = (typeof exportFailureCodes)[number];

/** An export as stored. The status shown also depends on the time. */
export type StoredExport = Readonly<{
  id: string;
  ownerId: string;
  format: ExportFormat;
  /** Frozen when requested; parsed again before it is used. */
  selection: ExportSelectionInput;
  status: ExportStatus;
  failureCode: ExportFailureCode | null;
  recordsTotal: number | null;
  recordsWritten: number;
  /** File of the current attempt; only a `done` export publishes it. */
  fileId: string | null;
  sizeBytes: number | null;
  requestedAt: Date;
  deadlineAt: Date;
  completedAt: Date | null;
  expiresAt: Date | null;
}>;

/** What the holder sees: state and counts, never values. */
export type ExportView = Readonly<{
  id: string;
  format: ExportFormat;
  selection: ExportSelectionInput;
  status: ExportStatus;
  failureCode: ExportFailureCode | null;
  recordsTotal: number | null;
  recordsWritten: number;
  sizeBytes: number | null;
  requestedAt: string;
  completedAt: string | null;
  expiresAt: string | null;
}>;

export const exportAuditActions = [
  'export_requested',
  'export_link_issued',
  'export_downloaded',
  'export_deleted',
] as const;
export type ExportAuditAction = (typeof exportAuditActions)[number];

/**
 * Append-only record of who exported what and when (INV-041). It has no field
 * for filters, counts, links or values, so none can be stored (INV-042).
 */
export type ExportAuditEvent = Readonly<{
  id: string;
  ownerId: string;
  exportId: string;
  action: ExportAuditAction;
  result: 'succeeded';
  occurredAt: Date;
  correlationId: string | null;
}>;

export type ExportFileReference = Readonly<{
  exportId: string;
  ownerId: string;
  fileId: string;
}>;

/** API side of the exports of one holder. */
export interface ExportRequestRepository {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  /**
   * Stores the export, its job, the audit event and the idempotent response
   * in one transaction, or returns the response of an identical request. Throws
   * ExportLimitError without storing anything when a limit is reached.
   */
  createAtomically(
    request: IdempotencyRequest,
    created: StoredExport,
    job: NewJob,
    event: ExportAuditEvent,
    limits: ExportLimits,
    response: string,
  ): Promise<string>;
  findByIdForOwner(id: string, ownerId: string): Promise<StoredExport | null>;
  /** Most recent first. */
  listForOwner(
    ownerId: string,
    limit: number,
  ): Promise<readonly StoredExport[]>;
  /** The link or the file is only handed over after this is stored. */
  recordAccess(event: ExportAuditEvent): Promise<void>;
  /**
   * Deletes the export the event names, in any state, with the parts of its
   * file, and stores the event, all in one transaction. False, changing
   * nothing, when the holder of the event has no such export.
   */
  deleteForOwner(event: ExportAuditEvent): Promise<boolean>;
}

/**
 * Worker side. The attempt that owns `fileId` is the only one that can change
 * the export: every method returns false or null, without changing anything,
 * after another attempt began, or the export finished or was deleted.
 */
export interface ExportGenerationRepository {
  begin(
    file: ExportFileReference,
    startedAt: Date,
  ): Promise<Readonly<{
    export: StoredExport;
    /** File of an interrupted attempt, to be deleted. */
    previousFileId: string | null;
  }> | null>;
  reportProgress(
    file: ExportFileReference,
    progress: Readonly<{ recordsTotal: number; recordsWritten: number }>,
  ): Promise<boolean>;
  /** Makes the finished file downloadable, in one statement. */
  publish(
    file: ExportFileReference,
    result: Readonly<{
      records: number;
      sizeBytes: number;
      completedAt: Date;
      expiresAt: Date;
    }>,
  ): Promise<boolean>;
  /** Ends the attempt: back to the queue, or failed when there is a code. */
  release(
    file: ExportFileReference,
    failureCode: ExportFailureCode | null,
    at: Date,
  ): Promise<boolean>;
}

export type ClosedExports = Readonly<{
  expired: number;
  /** Exports whose worker never finished. */
  abandoned: number;
  /** Longest time an expired file waited to be closed. */
  longestDelayMs: number;
}>;

/** Maintenance side; every method can be repeated. */
export interface ExportMaintenanceRepository {
  closeOverdue(now: Date): Promise<ClosedExports>;
  /** Deletes the rows of finished exports requested before this instant. */
  deleteFinished(requestedBefore: Date): Promise<number>;
}

/** Private temporary storage. No method gives a public address. */
export interface ExportFileStore {
  /** Writes the whole file and returns its size before any encoding. */
  save(
    file: ExportFileReference,
    content: AsyncIterable<Uint8Array>,
  ): Promise<number>;
  /** Null when the file is missing or cannot be read. */
  open(file: ExportFileReference): Promise<AsyncIterable<Uint8Array> | null>;
  existing(fileIds: readonly string[]): Promise<ReadonlySet<string>>;
  delete(fileId: string): Promise<void>;
  /** Deletes what no export refers to; returns how many parts it deleted. */
  deleteUnreferenced(): Promise<number>;
}

/** Signs the short-lived links; the signature reveals nothing about the file. */
export interface ExportDownloadSigner {
  sign(file: ExportFileReference, expiresAt: Date): string;
  verify(
    file: ExportFileReference,
    expiresAt: Date,
    signature: string,
  ): boolean;
}

export interface ExportAccessReader {
  /** True while the holder is active and still owns every selected id. */
  isAvailable(ownerId: string, selection: ExportSelection): Promise<boolean>;
}

/** Unknown and foreign ids get the same answer. */
export class ExportScopeUnavailableError extends Error {
  public constructor() {
    super('The selected scope is not available.');
    this.name = 'ExportScopeUnavailableError';
  }
}

/** One answer for unknown, foreign, unfinished and expired exports or links. */
export class ExportNotFoundError extends Error {
  public constructor() {
    super('The export was not found.');
    this.name = 'ExportNotFoundError';
  }
}

export type ExportLimitReason = 'active' | 'files' | 'system';

export class ExportLimitError extends Error {
  public constructor(public readonly reason: ExportLimitReason) {
    super('An export limit was reached.');
    this.name = 'ExportLimitError';
  }
}

/** The file grew over the storage limit; it is refused, never truncated. */
export class ExportFileTooLargeError extends Error {
  public constructor() {
    super('The export file is over the storage limit.');
    this.name = 'ExportFileTooLargeError';
  }
}

/** The canonical selection in the form parseExportSelection accepts. */
export function frozenExportSelection(
  selection: ExportSelection,
): ExportSelectionInput {
  const ids = (
    name: string,
    values: readonly string[],
  ): Record<string, readonly string[]> =>
    values.length === 0 ? {} : { [name]: values };
  return {
    ...ids('accountIds', selection.accountIds),
    ...ids('categoryIds', selection.categoryIds),
    ...ids('counterpartyIds', selection.counterpartyIds),
    from: selection.from?.toString() ?? null,
    sets: selection.sets,
    states: selection.states,
    timeZone: selection.timeZone,
    toExclusive: selection.toExclusive?.toString() ?? null,
  };
}

/**
 * State at this instant. Expiry and the generation deadline apply when the
 * export is read, so they do not depend on the cleanup having run.
 */
export function exportView(
  stored: StoredExport,
  now: Date,
  hasFile = true,
): ExportView {
  let { failureCode, status } = stored;
  if (
    (status === 'queued' || status === 'running') &&
    stored.deadlineAt.getTime() <= now.getTime()
  ) {
    status = 'failed';
    failureCode = 'timed_out';
  }
  if (status === 'done') {
    if ((stored.expiresAt?.getTime() ?? 0) <= now.getTime()) status = 'expired';
    else if (!hasFile) {
      status = 'failed';
      failureCode = 'file_unavailable';
    }
  }
  return {
    completedAt: stored.completedAt?.toISOString() ?? null,
    expiresAt: stored.expiresAt?.toISOString() ?? null,
    failureCode,
    format: stored.format,
    id: stored.id,
    recordsTotal: stored.recordsTotal,
    recordsWritten: stored.recordsWritten,
    requestedAt: stored.requestedAt.toISOString(),
    selection: stored.selection,
    sizeBytes: stored.sizeBytes,
    status,
  };
}

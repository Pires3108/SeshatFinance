import { civilDateAt } from '@seshat/domain';

import type { SecurityEventCorrelation } from '../auth/security-event.js';
import type { JobFactory } from '../jobs/job-factory.js';
import type { Clock } from '../ports/clock.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import { exportFormatWriters, type ExportFormat } from './export-formats.js';
import {
  defaultExportLimits,
  EXPORT_DEADLINE_MS,
  EXPORT_HISTORY_MS,
  EXPORT_LINK_LIFETIME_MS,
  exportGenerationJob,
  ExportNotFoundError,
  ExportScopeUnavailableError,
  exportView,
  frozenExportSelection,
  MAX_LISTED_EXPORTS,
  type ClosedExports,
  type ExportAccessReader,
  type ExportAuditAction,
  type ExportAuditEvent,
  type ExportDownloadSigner,
  type ExportFileReference,
  type ExportFileStore,
  type ExportLimits,
  type ExportMaintenanceRepository,
  type ExportRequestRepository,
  type ExportView,
  type StoredExport,
} from './export-request.js';
import {
  parseExportSelection,
  type ExportSelectionInput,
} from './export-selection.js';

/** Builds the audit events of the exports of a holder (INV-041). */
export class ExportAuditEvents {
  public constructor(
    private readonly identifiers: IdentifierGenerator,
    private readonly correlation: SecurityEventCorrelation,
  ) {}

  public create(
    action: ExportAuditAction,
    { exportId, ownerId }: Readonly<{ exportId: string; ownerId: string }>,
    occurredAt: Date,
  ): ExportAuditEvent {
    return {
      action,
      correlationId: this.correlation.currentCorrelationId(),
      exportId,
      id: this.identifiers.generate(),
      occurredAt,
      ownerId,
      result: 'succeeded',
    };
  }
}

/** Freezes the scope and queues the generation (US-085, ADR-062). */
export class RequestExportUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly access: ExportAccessReader,
    private readonly jobs: JobFactory,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly audit: ExportAuditEvents,
    private readonly limits: ExportLimits = defaultExportLimits,
  ) {}

  public async execute(
    command: Readonly<{
      ownerId: string;
      idempotencyKey: string;
      format: ExportFormat;
      selection: ExportSelectionInput;
    }>,
  ): Promise<ExportView> {
    const { format, ownerId } = command;
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const selection = parseExportSelection(command.selection);
    const frozen = frozenExportSelection(selection);
    const requestedAt = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: 'export.request',
      ownerId,
      payload: { format, selection: JSON.stringify(frozen) },
      requestedAt,
    };
    const replayed = await this.exports.findIdempotentResponse(request);
    if (replayed !== null) return JSON.parse(replayed) as ExportView;
    if (!(await this.access.isAvailable(ownerId, selection)))
      throw new ExportScopeUnavailableError();

    const id = this.identifiers.generate();
    const created: StoredExport = {
      completedAt: null,
      deadlineAt: new Date(requestedAt.getTime() + EXPORT_DEADLINE_MS),
      expiresAt: null,
      failureCode: null,
      fileId: null,
      format,
      id,
      ownerId,
      recordsTotal: null,
      recordsWritten: 0,
      requestedAt,
      selection: frozen,
      sizeBytes: null,
      status: 'queued',
    };
    const job = this.jobs.create(exportGenerationJob, {
      dedupe: ['export', id],
      ownerId,
      payload: { exportId: id },
    });
    const response = await this.exports.createAtomically(
      request,
      created,
      job,
      this.audit.create(
        'export_requested',
        { exportId: id, ownerId },
        requestedAt,
      ),
      this.limits,
      JSON.stringify(exportView(created, requestedAt)),
    );
    return JSON.parse(response) as ExportView;
  }
}

export class GetOwnedExportUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly files: Pick<ExportFileStore, 'existing'>,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: Readonly<{ exportId: string; ownerId: string }>,
  ): Promise<ExportView> {
    const stored = await this.exports.findByIdForOwner(
      command.exportId,
      command.ownerId,
    );
    if (stored === null) throw new ExportNotFoundError();
    const [view] = await views([stored], this.files, this.clock.now());
    if (view === undefined) throw new ExportNotFoundError();
    return view;
  }
}

export class ListOwnedExportsUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly files: Pick<ExportFileStore, 'existing'>,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: Readonly<{ ownerId: string }>,
  ): Promise<readonly ExportView[]> {
    return views(
      await this.exports.listForOwner(command.ownerId, MAX_LISTED_EXPORTS),
      this.files,
      this.clock.now(),
    );
  }
}

/**
 * Deletes an export before its time (ADR-062). A generation or a download in
 * progress stops at its next step, and links already issued stop working.
 * Repeating it changes nothing: the export is then as unknown as any other.
 */
export class DeleteOwnedExportUseCase {
  public constructor(
    private readonly exports: Pick<ExportRequestRepository, 'deleteForOwner'>,
    private readonly clock: Clock,
    private readonly audit: ExportAuditEvents,
  ) {}

  public async execute(
    command: Readonly<{ exportId: string; ownerId: string }>,
  ): Promise<void> {
    const event = this.audit.create(
      'export_deleted',
      command,
      this.clock.now(),
    );
    if (!(await this.exports.deleteForOwner(event)))
      throw new ExportNotFoundError();
  }
}

export type ExportDownload = Readonly<{
  fileName: string;
  contentType: string;
  sizeBytes: number;
  content: AsyncIterable<Uint8Array>;
}>;

/** What a link carries; it is useless without a session of the holder. */
export type ExportDownloadLink = Readonly<{
  expiresAt: Date;
  signature: string;
}>;

/** Issues a short-lived link, only while the file can be downloaded. */
export class IssueExportDownloadLinkUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly access: ExportAccessReader,
    private readonly files: Pick<ExportFileStore, 'existing'>,
    private readonly signer: ExportDownloadSigner,
    private readonly clock: Clock,
    private readonly audit: ExportAuditEvents,
  ) {}

  public async execute(
    command: Readonly<{ exportId: string; ownerId: string }>,
  ): Promise<ExportDownloadLink> {
    const now = this.clock.now();
    const { expiresAt: fileExpiresAt, file } = await authorizedFile(
      this.exports,
      this.access,
      command,
      now,
    );
    if (!(await this.files.existing([file.fileId])).has(file.fileId))
      throw new ExportNotFoundError();
    const expiresAt = new Date(
      Math.min(
        now.getTime() + EXPORT_LINK_LIFETIME_MS,
        fileExpiresAt.getTime(),
      ),
    );
    const signature = this.signer.sign(file, expiresAt);
    await this.exports.recordAccess(
      this.audit.create('export_link_issued', file, now),
    );
    return { expiresAt, signature };
  }
}

/**
 * Opens the file of a link. Besides the signature, it authorizes the download
 * again (RN-045, INV-035), so a revoked access also stops links already
 * issued. Any refusal gets the same answer.
 */
export class OpenOwnedExportFileUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly access: ExportAccessReader,
    private readonly files: Pick<ExportFileStore, 'open'>,
    private readonly signer: ExportDownloadSigner,
    private readonly clock: Clock,
    private readonly audit: ExportAuditEvents,
  ) {}

  public async execute(
    command: Readonly<{
      exportId: string;
      ownerId: string;
      link: ExportDownloadLink;
    }>,
  ): Promise<ExportDownload> {
    const { link } = command;
    const now = this.clock.now();
    if (link.expiresAt.getTime() <= now.getTime())
      throw new ExportNotFoundError();
    const { completedAt, expiresAt, file, format, sizeBytes, timeZone } =
      await authorizedFile(this.exports, this.access, command, now);
    if (!this.signer.verify(file, link.expiresAt, link.signature))
      throw new ExportNotFoundError();
    const content = await this.files.open(file);
    if (content === null) throw new ExportNotFoundError();
    await this.exports.recordAccess(
      this.audit.create('export_downloaded', file, now),
    );
    const { contentType, extension } = exportFormatWriters[format];
    return {
      content: untilExpiry(content, expiresAt, this.clock),
      contentType,
      // Only a date, in the zone of the export: never a name or an identifier.
      fileName: `seshat-exportacao-${civilDateAt(completedAt, timeZone).toString()}.${extension}`,
      sizeBytes,
    };
  }
}

/**
 * The published file of the holder, if the export is finished, not expired
 * and its scope is still available at this instant.
 */
async function authorizedFile(
  exports: ExportRequestRepository,
  access: ExportAccessReader,
  { exportId, ownerId }: Readonly<{ exportId: string; ownerId: string }>,
  now: Date,
): Promise<
  Readonly<{
    file: ExportFileReference;
    format: ExportFormat;
    sizeBytes: number;
    completedAt: Date;
    expiresAt: Date;
    timeZone: string;
  }>
> {
  const stored = await exports.findByIdForOwner(exportId, ownerId);
  if (stored === null || exportView(stored, now).status !== 'done')
    throw new ExportNotFoundError();
  const { completedAt, expiresAt, fileId, format, sizeBytes } = stored;
  const selection = parseExportSelection(stored.selection);
  if (
    fileId === null ||
    sizeBytes === null ||
    completedAt === null ||
    expiresAt === null ||
    !(await access.isAvailable(ownerId, selection))
  )
    throw new ExportNotFoundError();
  return {
    completedAt,
    expiresAt,
    file: { exportId, fileId, ownerId },
    format,
    sizeBytes,
    timeZone: selection.timeZone,
  };
}

export type ExportPurgeReport = ClosedExports &
  Readonly<{ partsDeleted: number; historyDeleted: number }>;

/** Idempotent cleanup. It also runs while the feature is off (ADR-062). */
export class PurgeExportsUseCase {
  public constructor(
    private readonly exports: ExportMaintenanceRepository,
    private readonly files: Pick<ExportFileStore, 'deleteUnreferenced'>,
    private readonly clock: Clock,
  ) {}

  public async execute(): Promise<ExportPurgeReport> {
    const now = this.clock.now();
    const closed = await this.exports.closeOverdue(now);
    const partsDeleted = await this.files.deleteUnreferenced();
    const historyDeleted = await this.exports.deleteFinished(
      new Date(now.getTime() - EXPORT_HISTORY_MS),
    );
    return { ...closed, historyDeleted, partsDeleted };
  }
}

/** A lost file is shown as a failure, so the holder can ask for another. */
async function views(
  stored: readonly StoredExport[],
  files: Pick<ExportFileStore, 'existing'>,
  now: Date,
): Promise<readonly ExportView[]> {
  const published = stored.flatMap((item) =>
    item.fileId !== null && exportView(item, now).status === 'done'
      ? [item.fileId]
      : [],
  );
  const existing: ReadonlySet<string> =
    published.length === 0 ? new Set() : await files.existing(published);
  return stored.map((item) =>
    exportView(item, now, item.fileId !== null && existing.has(item.fileId)),
  );
}

/** A slow download also stops when the file expires. */
async function* untilExpiry(
  content: AsyncIterable<Uint8Array>,
  expiresAt: Date,
  clock: Clock,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of content) {
    if (clock.now().getTime() >= expiresAt.getTime())
      throw new ExportNotFoundError();
    yield chunk;
  }
}

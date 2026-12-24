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
  exportGenerationJob,
  ExportNotFoundError,
  ExportScopeUnavailableError,
  exportView,
  frozenExportSelection,
  MAX_LISTED_EXPORTS,
  type ClosedExports,
  type ExportAccessReader,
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

/** Freezes the scope and queues the generation (US-085, ADR-062). */
export class RequestExportUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly access: ExportAccessReader,
    private readonly jobs: JobFactory,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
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

export type ExportDownload = Readonly<{
  fileName: string;
  contentType: string;
  sizeBytes: number;
  content: AsyncIterable<Uint8Array>;
}>;

/**
 * Authorizes every download again (RN-045, INV-035): the export must be of
 * the holder, finished and not expired, and its scope still available. Any
 * other case gets the same answer.
 */
export class OpenOwnedExportFileUseCase {
  public constructor(
    private readonly exports: ExportRequestRepository,
    private readonly access: ExportAccessReader,
    private readonly files: Pick<ExportFileStore, 'open'>,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: Readonly<{ exportId: string; ownerId: string }>,
  ): Promise<ExportDownload> {
    const { exportId, ownerId } = command;
    const stored = await this.exports.findByIdForOwner(exportId, ownerId);
    if (
      stored === null ||
      stored.fileId === null ||
      stored.sizeBytes === null ||
      stored.completedAt === null ||
      stored.expiresAt === null ||
      exportView(stored, this.clock.now()).status !== 'done' ||
      !(await this.access.isAvailable(
        ownerId,
        parseExportSelection(stored.selection),
      ))
    )
      throw new ExportNotFoundError();
    const content = await this.files.open({
      exportId,
      fileId: stored.fileId,
      ownerId,
    });
    if (content === null) throw new ExportNotFoundError();
    const { contentType, extension } = exportFormatWriters[stored.format];
    return {
      content: untilExpiry(content, stored.expiresAt, this.clock),
      contentType,
      // Only a date: never a name, a filter or an identifier.
      fileName: `seshat-exportacao-${stored.completedAt.toISOString().slice(0, 10)}.${extension}`,
      sizeBytes: stored.sizeBytes,
    };
  }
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

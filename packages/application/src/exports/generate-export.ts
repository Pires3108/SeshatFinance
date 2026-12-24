import { JobFailedError } from '../jobs/job-failure.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  BuildExportUseCase,
  MAX_EXPORT_RECORDS,
  type ExportDocument,
} from './build-export.js';
import {
  ExportFilterNotFoundError,
  ExportTooLargeError,
  XlsxLimitError,
} from './export-errors.js';
import { exportFormatWriters } from './export-formats.js';
import type { ExportSnapshotReader } from './export-ports.js';
import {
  EXPORT_LIFETIME_MS,
  EXPORT_SNAPSHOT_LIMIT_MS,
  exportFailureCodes,
  ExportFileTooLargeError,
  ExportScopeUnavailableError,
  type ExportAccessReader,
  type ExportFailureCode,
  type ExportFileReference,
  type ExportFileStore,
  type ExportGenerationRepository,
  type StoredExport,
} from './export-request.js';
import {
  InvalidExportSelectionError,
  parseExportSelection,
} from './export-selection.js';

const PROGRESS_INTERVAL_MS = 1_000;

export type GenerateExportCommand = Readonly<{
  exportId: string;
  ownerId: string;
  /** No other attempt follows: a failure is final. */
  lastAttempt: boolean;
  /** When the worker or the deadline of the job interrupts this attempt. */
  runUntil: Date;
  signal: AbortSignal;
}>;

/**
 * Generates one export in the worker (US-085, ADR-062). Delivery is at least
 * once: each attempt writes a file of its own, which nobody can reach until
 * one statement publishes it, and only the latest attempt can publish.
 */
export class GenerateExportUseCase {
  public constructor(
    private readonly exports: ExportGenerationRepository,
    private readonly access: ExportAccessReader,
    private readonly snapshots: ExportSnapshotReader,
    private readonly files: ExportFileStore,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly maxRecords: number = MAX_EXPORT_RECORDS,
  ) {}

  public async execute(command: GenerateExportCommand): Promise<void> {
    const file: ExportFileReference = {
      exportId: command.exportId,
      fileId: this.identifiers.generate(),
      ownerId: command.ownerId,
    };
    const begun = await this.exports.begin(file, this.clock.now());
    // Finished, expired or deleted: a repeated delivery has nothing to do.
    if (begun === null) return;
    try {
      if (begun.previousFileId !== null)
        await this.files.delete(begun.previousFileId);
      const written = await this.write(begun.export, file, command);
      const completedAt = this.clock.now();
      const published = await this.exports.publish(file, {
        ...written,
        completedAt,
        expiresAt: new Date(completedAt.getTime() + EXPORT_LIFETIME_MS),
      });
      if (!published) await this.files.delete(file.fileId);
    } catch (error) {
      const failure = failureOf(error);
      const final =
        !command.signal.aborted && (!failure.retryable || command.lastAttempt);
      await this.release(file, final ? failure.code : null);
      throw new JobFailedError(failure.code, { retryable: failure.retryable });
    }
  }

  /** The snapshot is closed before the file is published. */
  private async write(
    stored: StoredExport,
    file: ExportFileReference,
    { runUntil, signal }: GenerateExportCommand,
  ): Promise<Readonly<{ records: number; sizeBytes: number }>> {
    if (
      runUntil.getTime() - this.clock.now().getTime() <
      EXPORT_SNAPSHOT_LIMIT_MS
    )
      // Only the deadline leaves so little time, so a retry has even less.
      throw new JobFailedError('timed_out', { retryable: false });
    const selection = parseExportSelection(stored.selection);
    if (!(await this.access.isAvailable(file.ownerId, selection)))
      throw new ExportScopeUnavailableError();
    const build = new BuildExportUseCase(
      interruptible(this.snapshots, signal),
      this.clock,
      this.maxRecords,
    );
    return build.execute(file.ownerId, stored.selection, async (document) => {
      const records = document.manifest.sets.reduce(
        (sum, set) => sum + set.records,
        0,
      );
      const observed = await this.observe(document, file, records);
      const sizeBytes = await this.files.save(
        file,
        bytes(exportFormatWriters[stored.format].write(observed)),
      );
      return { records, sizeBytes };
    });
  }

  /** Reports counts at most once a second while the pages are read. */
  private async observe(
    document: ExportDocument,
    file: ExportFileReference,
    recordsTotal: number,
  ): Promise<ExportDocument> {
    let recordsWritten = 0;
    let reportedAt = this.clock.now().getTime();
    const report = async (): Promise<void> => {
      if (
        !(await this.exports.reportProgress(file, {
          recordsTotal,
          recordsWritten,
        }))
      )
        throw new JobFailedError('superseded');
    };
    await report();
    const { clock } = this;
    return {
      manifest: document.manifest,
      sets: document.sets.map((set) => ({
        name: set.name,
        pages: async function* () {
          for await (const page of set.pages()) {
            yield page;
            recordsWritten += page.length;
            const now = clock.now().getTime();
            if (now - reportedAt < PROGRESS_INTERVAL_MS) continue;
            reportedAt = now;
            await report();
          }
        },
      })),
    };
  }

  /**
   * Deletes the file only when this attempt still owned the export. Otherwise
   * the export may have been published just before a lost answer, and the
   * cleanup deletes whatever nobody refers to.
   */
  private async release(
    file: ExportFileReference,
    failureCode: ExportFailureCode | null,
  ): Promise<void> {
    try {
      if (await this.exports.release(file, failureCode, this.clock.now()))
        await this.files.delete(file.fileId);
    } catch {
      // The deadline of the export and the cleanup end what stays behind.
    }
  }
}

/** Stops between reads after an abort: a query is never cut in the middle. */
function interruptible(
  snapshots: ExportSnapshotReader,
  signal: AbortSignal,
): ExportSnapshotReader {
  return {
    withSnapshot: (ownerId, work) =>
      snapshots.withSnapshot(ownerId, (source) =>
        work({
          readByKeys: (...query) => {
            signal.throwIfAborted();
            return source.readByKeys(...query);
          },
          readPage: (...query) => {
            signal.throwIfAborted();
            return source.readPage(...query);
          },
        }),
      ),
  };
}

async function* bytes(
  chunks: AsyncIterable<string | Uint8Array>,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of chunks)
    yield typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
}

function failureOf(
  error: unknown,
): Readonly<{ code: ExportFailureCode; retryable: boolean }> {
  if (error instanceof ExportTooLargeError)
    return { code: 'too_many_records', retryable: false };
  if (error instanceof ExportFileTooLargeError)
    return { code: 'file_too_large', retryable: false };
  if (error instanceof XlsxLimitError)
    return {
      code: error.limit === 'file_size' ? 'file_too_large' : 'format_limit',
      retryable: false,
    };
  if (
    error instanceof ExportScopeUnavailableError ||
    error instanceof ExportFilterNotFoundError
  )
    return { code: 'access_revoked', retryable: false };
  if (error instanceof InvalidExportSelectionError)
    return { code: 'generation_failed', retryable: false };
  if (error instanceof JobFailedError)
    return {
      code:
        exportFailureCodes.find((code) => code === error.code) ??
        'generation_failed',
      retryable: error.retryable,
    };
  return { code: 'generation_failed', retryable: true };
}

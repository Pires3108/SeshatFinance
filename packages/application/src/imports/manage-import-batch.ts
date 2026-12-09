import {
  ImportBatch,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_ROWS,
  IMPORT_STAGING_RETENTION_DAYS,
  isStagedRowValid,
  stageImportRow,
  type Account,
  type Currency,
  type ImportBatchSnapshot,
  type ImportFormat,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type {
  ContentDigest,
  ImportAccountDirectory,
  ImportBatchRepository,
  ImportFileInspector,
  ImportFileRejection,
  ImportStagedRowPage,
  StagedRowRecord,
  StatementParser,
} from './import-ports.js';

export const CREATE_IMPORT_BATCH_OPERATION = 'import-batch.create';
export const IMPORT_PAGE_MAX_LIMIT = 200;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const PURGE_PAGE_SIZE = 100;
const PURGE_MAX_PAGES_PER_RUN = 50;

export class ImportFileTooLargeError extends Error {
  public constructor() {
    super('The import file exceeds the size limit.');
    this.name = 'ImportFileTooLargeError';
  }
}

export class ImportFileRejectedError extends Error {
  public constructor(public readonly reason: ImportFileRejection) {
    super('The import file type was rejected.');
    this.name = 'ImportFileRejectedError';
  }
}

export class ImportFormatUnavailableError extends Error {
  public constructor() {
    super('The import format is not available yet.');
    this.name = 'ImportFormatUnavailableError';
  }
}

export class ImportRowLimitExceededError extends Error {
  public constructor() {
    super('The import file exceeds the row limit.');
    this.name = 'ImportRowLimitExceededError';
  }
}

export class ImportAccountUnavailableError extends Error {
  public constructor() {
    super('The target account was not found for the holder.');
    this.name = 'ImportAccountUnavailableError';
  }
}

export class ImportBatchNotFoundError extends Error {
  public constructor() {
    super('Owned import batch was not found.');
    this.name = 'ImportBatchNotFoundError';
  }
}

export class ImportBatchConflictError extends Error {
  public constructor() {
    super('The import batch was changed by another request.');
    this.name = 'ImportBatchConflictError';
  }
}

/** Parsers by format; a format without a parser is not available yet. */
export class StatementParserRegistry {
  private readonly parsers = new Map<ImportFormat, StatementParser>();

  public constructor(parsers: readonly StatementParser[]) {
    for (const parser of parsers) this.parsers.set(parser.format, parser);
  }

  public get(format: ImportFormat): StatementParser | null {
    return this.parsers.get(format) ?? null;
  }
}

/** Uses the public accounts use case; never the accounts repository. */
export class OwnedImportAccountDirectory implements ImportAccountDirectory {
  public constructor(
    private readonly accounts: Readonly<{
      execute(accountId: string, actorId: string): Promise<Account | null>;
    }>,
  ) {}

  public async activeAccountCurrency(
    ownerId: string,
    accountId: string,
  ): Promise<Currency | null> {
    const account = await this.accounts.execute(accountId, ownerId);
    if (account?.lifecycle !== 'active') return null;
    return account.initialBalance.currency;
  }
}

export type CreateImportBatchCommand = Readonly<{
  actorId: string;
  idempotencyKey: string;
  accountId: string;
  fileName: string;
  /** Read in memory only; never persisted (ADR-051, RN-044). */
  bytes: Uint8Array;
  declaredFormat?: ImportFormat | undefined;
}>;

export type ImportPageQuery = Readonly<{ offset?: number; limit?: number }>;

export type ImportBatchDetails = Readonly<{
  batch: ImportBatch;
  rows: ImportStagedRowPage;
  offset: number;
  limit: number;
}>;

/**
 * Validates the file, parses it and stages normalized rows atomically. The
 * staging never writes transactions or balances (RN-038, INV-030).
 */
export class CreateImportBatchUseCase {
  public constructor(
    private readonly batches: ImportBatchRepository,
    private readonly accounts: ImportAccountDirectory,
    private readonly inspector: ImportFileInspector,
    private readonly parsers: StatementParserRegistry,
    private readonly digest: ContentDigest,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: CreateImportBatchCommand,
  ): Promise<ImportBatch> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    if (command.bytes.byteLength > IMPORT_MAX_FILE_BYTES) {
      throw new ImportFileTooLargeError();
    }
    const inspection = this.inspector.inspect({
      bytes: command.bytes,
      declaredFormat: command.declaredFormat,
      fileName: command.fileName,
    });
    if (!inspection.ok) throw new ImportFileRejectedError(inspection.reason);
    const format = inspection.format;
    const parser = this.parsers.get(format);
    if (parser === null) throw new ImportFormatUnavailableError();

    const at = this.clock.now();
    const contentSha256 = this.digest.sha256Hex(command.bytes);
    const request: IdempotencyRequest = {
      key,
      operation: CREATE_IMPORT_BATCH_OPERATION,
      ownerId: command.actorId,
      payload: {
        accountId: command.accountId.toLowerCase(),
        contentSha256,
        format,
      },
      requestedAt: at,
    };
    const replayed = await this.batches.findIdempotentResponse(request);
    if (replayed !== null) return parseImportBatchResponse(replayed);

    const currency = await this.accounts.activeAccountCurrency(
      command.actorId,
      command.accountId,
    );
    if (currency === null) throw new ImportAccountUnavailableError();

    const batch = ImportBatch.receive({
      accountId: command.accountId.toLowerCase(),
      contentSha256,
      currency,
      fileName: command.fileName,
      format,
      id: this.identifiers.generate(),
      ownerId: command.actorId,
      receivedAt: at,
    });
    batch.startValidation(at);
    const parsed = parser.parse({
      bytes: command.bytes,
      maxRows: IMPORT_MAX_ROWS,
    });
    let rows: StagedRowRecord[] = [];
    if (!parsed.ok) {
      if (parsed.reason === 'too_many_rows') {
        throw new ImportRowLimitExceededError();
      }
      batch.fail(parsed.reason, at);
    } else if (parsed.rows.length > IMPORT_MAX_ROWS) {
      throw new ImportRowLimitExceededError();
    } else if (parsed.rows.length === 0) {
      batch.fail('no_rows', at);
    } else {
      rows = parsed.rows.map((raw) => ({
        ...stageImportRow(raw, currency),
        id: this.identifiers.generate(),
      }));
      const valid = rows.filter(isStagedRowValid).length;
      batch.presentPreview(
        { invalid: rows.length - valid, rows: rows.length, valid },
        at,
      );
    }
    const stored = await this.batches.stageAtomically(
      request,
      batch,
      rows,
      serializeImportBatchResponse,
    );
    return parseImportBatchResponse(stored);
  }
}

export class GetOwnedImportBatchUseCase {
  public constructor(
    private readonly batches: Pick<
      ImportBatchRepository,
      'findByIdForOwner' | 'listRowsForOwner'
    >,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; batchId: string }> & ImportPageQuery,
  ): Promise<ImportBatchDetails> {
    const batch = await this.batches.findByIdForOwner(
      query.batchId,
      query.actorId,
    );
    if (batch === null) throw new ImportBatchNotFoundError();
    const page = pageOf(query);
    const rows = await this.batches.listRowsForOwner(
      batch.id,
      query.actorId,
      page,
    );
    return { batch, rows, ...page };
  }
}

export class ListOwnedImportBatchesUseCase {
  public constructor(
    private readonly batches: Pick<ImportBatchRepository, 'listForOwner'>,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string }> & ImportPageQuery,
  ): Promise<
    Readonly<{
      batches: readonly ImportBatch[];
      totalCount: number;
      offset: number;
      limit: number;
    }>
  > {
    const page = pageOf(query);
    const result = await this.batches.listForOwner(query.actorId, page);
    return { ...result, ...page };
  }
}

/** The owner abandons an unconfirmed batch; its staged rows are deleted. */
export class DiscardOwnedImportBatchUseCase {
  public constructor(
    private readonly batches: Pick<
      ImportBatchRepository,
      'findByIdForOwner' | 'saveDiscarded'
    >,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: Readonly<{ actorId: string; batchId: string }>,
  ): Promise<ImportBatch> {
    const batch = await this.batches.findByIdForOwner(
      command.batchId,
      command.actorId,
    );
    if (batch === null) throw new ImportBatchNotFoundError();
    const expectedVersion = batch.version;
    batch.discard(this.clock.now());
    if (!(await this.batches.saveDiscarded(batch, expectedVersion))) {
      throw new ImportBatchConflictError();
    }
    return batch;
  }
}

/**
 * Retention (ADR-051): unconfirmed batches unchanged for 7 days lose their
 * staged rows and become discarded; batch metadata is kept (RF-079).
 */
export class PurgeAbandonedImportStagingUseCase {
  private readonly pageSize: number;
  private readonly maxPages: number;

  public constructor(
    private readonly batches: Pick<
      ImportBatchRepository,
      'findStale' | 'saveDiscarded'
    >,
    private readonly clock: Clock,
    options: Readonly<{ pageSize?: number; maxPages?: number }> = {},
  ) {
    this.pageSize = options.pageSize ?? PURGE_PAGE_SIZE;
    this.maxPages = options.maxPages ?? PURGE_MAX_PAGES_PER_RUN;
  }

  /**
   * Keeps reading pages while a page is full, up to a per-run cap; the
   * next hourly run continues. Stops early when a page makes no progress.
   */
  public async execute(): Promise<
    Readonly<{ purged: number; skipped: number; pages: number }>
  > {
    const now = this.clock.now();
    const cutoff = new Date(
      now.getTime() - IMPORT_STAGING_RETENTION_DAYS * DAY_MILLISECONDS,
    );
    let purged = 0;
    let skipped = 0;
    let pages = 0;
    while (pages < this.maxPages) {
      const page = await this.batches.findStale(cutoff, this.pageSize);
      pages += 1;
      let progressed = false;
      for (const batch of page) {
        const expectedVersion = batch.version;
        batch.discard(now);
        if (await this.batches.saveDiscarded(batch, expectedVersion)) {
          purged += 1;
          progressed = true;
        } else skipped += 1;
      }
      if (page.length < this.pageSize || !progressed) break;
    }
    return { pages, purged, skipped };
  }
}

function pageOf(query: ImportPageQuery): { offset: number; limit: number } {
  const offset = query.offset ?? 0;
  const limit = query.limit ?? 50;
  return {
    limit: Math.min(Math.max(Math.trunc(limit), 1), IMPORT_PAGE_MAX_LIMIT),
    offset: Math.max(Math.trunc(offset), 0),
  };
}

export function serializeImportBatchResponse(batch: ImportBatch): string {
  const snapshot = batch.toSnapshot();
  return JSON.stringify({
    ...snapshot,
    createdAt: snapshot.createdAt.toISOString(),
    discardedAt: snapshot.discardedAt?.toISOString() ?? null,
    updatedAt: snapshot.updatedAt.toISOString(),
  });
}

export function parseImportBatchResponse(response: string): ImportBatch {
  const raw = JSON.parse(response) as Omit<
    ImportBatchSnapshot,
    'createdAt' | 'updatedAt' | 'discardedAt'
  > & { createdAt: string; updatedAt: string; discardedAt: string | null };
  return ImportBatch.restore({
    ...raw,
    createdAt: new Date(raw.createdAt),
    discardedAt: raw.discardedAt === null ? null : new Date(raw.discardedAt),
    updatedAt: new Date(raw.updatedAt),
  });
}

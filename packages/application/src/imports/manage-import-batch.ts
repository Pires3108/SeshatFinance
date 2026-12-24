import {
  canonicalImportMappingJson,
  ImportBatch,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_ROWS,
  IMPORT_STAGING_RETENTION_DAYS,
  isCardBankTemplate,
  isStagedRowValid,
  stageImportRow,
  type Account,
  type Currency,
  type ImportBankTemplateReading,
  type ImportBatchSnapshot,
  type ImportFormat,
  type ImportMapping,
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
  ImportBankTemplateChoice,
  ImportBatchRepository,
  ImportFileInspector,
  ImportFileRejection,
  ImportMappingTemplateRepository,
  ImportStagedRowPage,
  StagedRowRecord,
  StatementParser,
  StatementParseFailure,
  StatementParseInput,
  StatementParseResult,
  StatementSheetPreview,
} from './import-ports.js';
import { StatementReaderBusyError } from './import-ports.js';
import {
  reviseImportDuplicates,
  withImportDuplicates,
} from './import-duplicates.js';
import { ImportMappingTemplateNotFoundError } from './manage-import-mapping-template.js';
import {
  summarizeImportBatch,
  type ImportBatchSummary,
} from './import-batch-summary.js';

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

export class ImportMappingTemplateFormatMismatchError extends Error {
  public constructor() {
    super('The mapping template belongs to another file format.');
    this.name = 'ImportMappingTemplateFormatMismatchError';
  }
}

/** A mapping that cannot apply to the file, such as a sheet for a CSV. */
export class ImportMappingNotApplicableError extends Error {
  public constructor() {
    super('The column mapping does not apply to this file format.');
    this.name = 'ImportMappingNotApplicableError';
  }
}

/** Formats read as a table, where a column mapping applies (US-073). */
const tabularFormats: readonly ImportFormat[] = ['csv', 'xlsx'];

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

  public async isCardAccount(
    ownerId: string,
    accountId: string,
  ): Promise<boolean> {
    const account = await this.accounts.execute(accountId, ownerId);
    return account?.type.key === 'credit-card';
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
  /** Explicit column mapping (CSV, XLSX); ignored for OFX and JSON. */
  mapping?: ImportMapping | undefined;
  /** Saved template whose mapping applies; owner-scoped. */
  templateId?: string | undefined;
  /** `none` refuses the bank template found in the file (US-079). */
  bankTemplate?: ImportBankTemplateChoice | undefined;
}>;

export type ImportPageQuery = Readonly<{ offset?: number; limit?: number }>;

export type ImportBatchDetails = Readonly<{
  batch: ImportBatch;
  summary: ImportBatchSummary;
  rows: ImportStagedRowPage;
  offset: number;
  limit: number;
}>;

/**
 * Validates the file, parses it and stages normalized rows atomically. The
 * staging never writes transactions or balances (RN-038, INV-030).
 */
export class CreateImportBatchUseCase {
  /** Holders with a PDF being read or waiting for its turn (ADR-056). */
  private readonly readingOwners = new Set<string>();

  public constructor(
    private readonly batches: ImportBatchRepository,
    private readonly accounts: ImportAccountDirectory,
    private readonly inspector: ImportFileInspector,
    private readonly parsers: StatementParserRegistry,
    private readonly digest: ContentDigest,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly templates: Pick<
      ImportMappingTemplateRepository,
      'findByIdForOwner'
    > = { findByIdForOwner: () => Promise.resolve(null) },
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

    const tabular = tabularFormats.includes(format);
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
        ...(tabular && command.mapping !== undefined
          ? { mapping: canonicalImportMappingJson(command.mapping) }
          : {}),
        ...(tabular && command.templateId !== undefined
          ? { templateId: command.templateId.toLowerCase() }
          : {}),
        ...(command.bankTemplate === 'none' ? { bankTemplate: 'none' } : {}),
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
    const { mapping, mappingTemplateId } = tabular
      ? await this.resolveMapping(command, format)
      : { mapping: null, mappingTemplateId: null };

    const batch = ImportBatch.receive({
      accountId: command.accountId.toLowerCase(),
      contentSha256,
      currency,
      fileName: command.fileName,
      format,
      id: this.identifiers.generate(),
      mapping,
      mappingTemplateId,
      ownerId: command.actorId,
      receivedAt: at,
    });
    batch.startValidation(at);
    const parsed = await this.parseInTurn(command.actorId, parser, {
      bankTemplate: command.bankTemplate,
      bytes: command.bytes,
      mapping,
      maxRows: IMPORT_MAX_ROWS,
    });
    const bankTemplate = parsed.bankTemplate ?? null;
    let rows: StagedRowRecord[] = [];
    if (!parsed.ok) {
      if (parsed.reason === 'too_many_rows') {
        throw new ImportRowLimitExceededError();
      }
      // US-078: `no_extractable_text` is where a scanned PDF leaves for OCR
      // instead of failing (ADR-052). Until then it is a safe refusal.
      batch.fail(parsed.reason, at, bankTemplate);
    } else if (parsed.rows.length > IMPORT_MAX_ROWS) {
      throw new ImportRowLimitExceededError();
    } else if (parsed.rows.length === 0) {
      batch.fail('no_rows', at, bankTemplate);
    } else if (
      bankTemplate?.status === 'applied' &&
      isCardBankTemplate(bankTemplate.template) &&
      !(await this.accounts.isCardAccount(command.actorId, command.accountId))
    ) {
      // INV-014: a purchase does not reduce the paying account, and the
      // payment of the invoice already does (ADR-057).
      batch.fail('card_account_required', at, bankTemplate);
    } else {
      const staged: StagedRowRecord[] = parsed.rows.map((raw) => ({
        ...stageImportRow(raw, currency),
        duplicate: null,
        editedAt: null,
        excluded: false,
        id: this.identifiers.generate(),
      }));
      // Duplicate suspicions (US-075): owner and account only. The
      // confirmation checks the candidates again inside its transaction.
      const candidates = await this.batches.findDuplicateCandidates(
        command.actorId,
        batch.toSnapshot().accountId,
        staged,
      );
      rows = withImportDuplicates(
        staged,
        reviseImportDuplicates(staged, candidates, currency),
      );
      const valid = rows.filter(isStagedRowValid).length;
      batch.presentPreview(
        { invalid: rows.length - valid, rows: rows.length, valid },
        at,
        parsed.document ?? null,
        bankTemplate,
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

  /**
   * PDF reading is the only slow one, and its line is shared by everyone:
   * each holder takes one place at most, reading or waiting.
   */
  private async parseInTurn(
    ownerId: string,
    parser: StatementParser,
    input: StatementParseInput,
  ): Promise<StatementParseResult> {
    if (parser.format !== 'pdf') return parser.parse(input);
    if (this.readingOwners.has(ownerId)) throw new StatementReaderBusyError();
    this.readingOwners.add(ownerId);
    try {
      return await parser.parse(input);
    } finally {
      this.readingOwners.delete(ownerId);
    }
  }

  /** An explicit mapping wins; otherwise the owner's template, if any. */
  private async resolveMapping(
    command: CreateImportBatchCommand,
    format: ImportFormat,
  ): Promise<{
    mapping: ImportMapping | null;
    mappingTemplateId: string | null;
  }> {
    if (command.mapping !== undefined) {
      if (format === 'csv' && command.mapping.sheet !== undefined) {
        throw new ImportMappingNotApplicableError();
      }
      return { mapping: command.mapping, mappingTemplateId: null };
    }
    if (command.templateId === undefined) {
      return { mapping: null, mappingTemplateId: null };
    }
    const template = await this.templates.findByIdForOwner(
      command.templateId,
      command.actorId,
    );
    if (template === null) throw new ImportMappingTemplateNotFoundError();
    if (template.format !== format) {
      throw new ImportMappingTemplateFormatMismatchError();
    }
    return { mapping: template.mapping, mappingTemplateId: template.id };
  }
}

export type ImportFileInspectionResult = Readonly<{
  format: ImportFormat;
  /** Whether a column mapping applies (CSV, XLSX). */
  mappingApplicable: boolean;
  sheets: readonly StatementSheetPreview[];
  suggestedMapping: ImportMapping | null;
  /** Bank template found in a CSV (US-079); others are read on upload. */
  bankTemplate: ImportBankTemplateReading | null;
  /** Why the content could not be read; null when it was. */
  failureCode: StatementParseFailure | null;
}>;

/**
 * Reads a file in memory to show its sheets and columns before mapping
 * (US-073). Nothing is persisted and no content is logged (ADR-051).
 */
export class InspectImportFileUseCase {
  public constructor(
    private readonly inspector: ImportFileInspector,
    private readonly parsers: StatementParserRegistry,
  ) {}

  public execute(
    command: Readonly<{
      fileName: string;
      bytes: Uint8Array;
      declaredFormat?: ImportFormat | undefined;
    }>,
  ): ImportFileInspectionResult {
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
    const mappingApplicable = tabularFormats.includes(format);
    const empty = { bankTemplate: null, sheets: [], suggestedMapping: null };
    if (!mappingApplicable || parser.preview === undefined) {
      return { ...empty, failureCode: null, format, mappingApplicable };
    }
    const preview = parser.preview({ bytes: command.bytes });
    return preview.ok
      ? {
          bankTemplate: preview.bankTemplate ?? null,
          failureCode: null,
          format,
          mappingApplicable,
          sheets: preview.sheets,
          suggestedMapping: preview.suggestedMapping,
        }
      : { ...empty, failureCode: preview.reason, format, mappingApplicable };
  }
}

export class GetOwnedImportBatchUseCase {
  public constructor(
    private readonly batches: Pick<
      ImportBatchRepository,
      'findByIdForOwner' | 'listRowsForOwner' | 'summarizeRowsForOwner'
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
    const counts = await this.batches.summarizeRowsForOwner(
      batch.id,
      query.actorId,
    );
    return {
      batch,
      rows,
      summary: summarizeImportBatch(batch, counts),
      ...page,
    };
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
    confirmedAt: snapshot.confirmedAt?.toISOString() ?? null,
    createdAt: snapshot.createdAt.toISOString(),
    discardedAt: snapshot.discardedAt?.toISOString() ?? null,
    updatedAt: snapshot.updatedAt.toISOString(),
  });
}

export function parseImportBatchResponse(response: string): ImportBatch {
  const raw = JSON.parse(response) as Omit<
    ImportBatchSnapshot,
    'createdAt' | 'updatedAt' | 'discardedAt' | 'confirmedAt'
  > & {
    confirmedAt?: string | null;
    createdAt: string;
    updatedAt: string;
    discardedAt: string | null;
    mapping?: ImportBatchSnapshot['mapping'];
    mappingTemplateId?: string | null;
  };
  return ImportBatch.restore({
    ...raw,
    mapping: raw.mapping ?? null,
    mappingTemplateId: raw.mappingTemplateId ?? null,
    confirmedAt:
      raw.confirmedAt === undefined || raw.confirmedAt === null
        ? null
        : new Date(raw.confirmedAt),
    createdAt: new Date(raw.createdAt),
    discardedAt: raw.discardedAt === null ? null : new Date(raw.discardedAt),
    updatedAt: new Date(raw.updatedAt),
  });
}

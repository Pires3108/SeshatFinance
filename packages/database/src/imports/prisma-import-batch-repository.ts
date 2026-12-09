import type {
  IdempotencyRequest,
  ImportBatchRepository,
  ImportStagedRowPage,
  StagedRowRecord,
} from '@seshat/application';
import {
  Currency,
  ImportBatch,
  Money,
  type ImportBatchStatus,
  type ImportFailureCode,
  type ImportFormat,
  canonicalImportMappingJson,
  isStagedRowErrorCode,
  isStagedRowErrorField,
  parseImportMapping,
  stagedRowError,
  type StagedRowError,
  type TransactionKind,
} from '@seshat/domain';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';

type PersistedBatch = Prisma.ImportBatchGetPayload<object>;
type PersistedRow = Prisma.ImportStagedRowGetPayload<object>;

const INSERT_CHUNK = 1000;
const STAGING_TIMEOUT_MILLISECONDS = 60_000;
const openStatuses: readonly ImportBatchStatus[] = [
  'received',
  'validating',
  'preview',
  'failed',
];

/**
 * Persists import batches and their staging (ADR-051). It never touches the
 * transactions table: staging is neutral until confirmation (INV-030).
 */
export class PrismaImportBatchRepository implements ImportBatchRepository {
  public constructor(private readonly client: PrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return findActiveIdempotentResponse(this.client, request);
  }

  public stageAtomically(
    request: IdempotencyRequest,
    batch: ImportBatch,
    rows: readonly StagedRowRecord[],
    serialize: (batch: ImportBatch) => string,
  ): Promise<string> {
    return this.client.$transaction(
      async (client) => {
        const replayed = await claimIdempotencyKey(client, request);
        if (replayed !== null) return replayed;
        const value = batch.toSnapshot();
        await client.importBatch.create({ data: batchColumns(batch) });
        const currency = batch.currency;
        for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
          await client.importStagedRow.createMany({
            data: rows
              .slice(start, start + INSERT_CHUNK)
              .map((row) => rowColumns(row, value.id, value.ownerId, currency)),
          });
        }
        const response = serialize(batch);
        await storeIdempotentResponse(client, request, response);
        return response;
      },
      { maxWait: 10_000, timeout: STAGING_TIMEOUT_MILLISECONDS },
    );
  }

  public async findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportBatch | null> {
    const row = await this.client.importBatch.findFirst({
      where: { id, ownerId },
    });
    return row === null ? null : restoreBatch(row);
  }

  public async listForOwner(
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<
    Readonly<{ batches: readonly ImportBatch[]; totalCount: number }>
  > {
    const [rows, totalCount] = await this.client.$transaction([
      this.client.importBatch.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.limit,
        where: { ownerId },
      }),
      this.client.importBatch.count({ where: { ownerId } }),
    ]);
    return { batches: rows.map(restoreBatch), totalCount };
  }

  public async listRowsForOwner(
    batchId: string,
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<ImportStagedRowPage> {
    const batch = await this.client.importBatch.findFirst({
      select: { currencyCode: true, currencyMinorUnitScale: true },
      where: { id: batchId, ownerId },
    });
    if (batch === null) return { rows: [], totalCount: 0 };
    const currency = Currency.create(
      batch.currencyCode,
      batch.currencyMinorUnitScale,
    );
    const where = { batchId, ownerId };
    const [rows, totalCount] = await this.client.$transaction([
      this.client.importStagedRow.findMany({
        orderBy: { rowNumber: 'asc' },
        skip: page.offset,
        take: page.limit,
        where,
      }),
      this.client.importStagedRow.count({ where }),
    ]);
    return { rows: rows.map((row) => restoreRow(row, currency)), totalCount };
  }

  public saveDiscarded(
    batch: ImportBatch,
    expectedVersion: number,
  ): Promise<boolean> {
    const value = batch.toSnapshot();
    return this.client.$transaction(async (client) => {
      const updated = await client.importBatch.updateMany({
        data: {
          discardedAt: value.discardedAt,
          status: value.status,
          updatedAt: value.updatedAt,
          version: value.version,
        },
        where: {
          id: value.id,
          ownerId: value.ownerId,
          version: expectedVersion,
        },
      });
      if (updated.count !== 1) return false;
      await client.importStagedRow.deleteMany({
        where: { batchId: value.id, ownerId: value.ownerId },
      });
      return true;
    });
  }

  public async findStale(
    cutoff: Date,
    limit: number,
  ): Promise<readonly ImportBatch[]> {
    const rows = await this.client.importBatch.findMany({
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      where: {
        status: { in: [...openStatuses] },
        updatedAt: { lt: cutoff },
      },
    });
    return rows.map(restoreBatch);
  }
}

function batchColumns(
  batch: ImportBatch,
): Prisma.ImportBatchUncheckedCreateInput {
  const value = batch.toSnapshot();
  return {
    accountId: value.accountId,
    contentSha256: value.contentSha256,
    createdAt: value.createdAt,
    currencyCode: value.currency.code,
    currencyMinorUnitScale: value.currency.minorUnitScale,
    discardedAt: value.discardedAt,
    failureCode: value.failureCode,
    fileName: value.fileName,
    format: value.format,
    id: value.id,
    invalidRows: value.totals.invalid,
    ...(value.mapping === null
      ? {}
      : {
          mapping: JSON.parse(
            canonicalImportMappingJson(value.mapping),
          ) as Prisma.InputJsonObject,
          mappingTemplateId: value.mappingTemplateId,
        }),
    ownerId: value.ownerId,
    status: value.status,
    totalRows: value.totals.rows,
    updatedAt: value.updatedAt,
    validRows: value.totals.valid,
    version: value.version,
  };
}

function rowColumns(
  row: StagedRowRecord,
  batchId: string,
  ownerId: string,
  currency: Currency,
): Prisma.ImportStagedRowCreateManyInput {
  return {
    amountMinorUnits:
      row.amount === null
        ? null
        : Money.fromDecimal(row.amount, currency).toMinorUnits().toString(),
    batchId,
    counterpartyName: row.counterpartyName,
    description: row.description,
    externalId: row.externalId,
    id: row.id,
    kind: row.kind,
    occurredOn:
      row.occurredOn === null ? null : new Date(`${row.occurredOn}T00:00:00Z`),
    ownerId,
    rowNumber: row.rowNumber,
    validationErrors: row.errors.map(({ code, field }) => ({ code, field })),
  };
}

function restoreBatch(row: PersistedBatch): ImportBatch {
  return ImportBatch.restore({
    accountId: row.accountId,
    contentSha256: row.contentSha256,
    createdAt: row.createdAt,
    currency: {
      code: row.currencyCode,
      minorUnitScale: row.currencyMinorUnitScale,
    },
    discardedAt: row.discardedAt,
    failureCode: row.failureCode as ImportFailureCode | null,
    fileName: row.fileName,
    format: row.format as ImportFormat,
    id: row.id,
    mapping: row.mapping === null ? null : parseImportMapping(row.mapping),
    mappingTemplateId: row.mappingTemplateId,
    ownerId: row.ownerId,
    status: row.status as ImportBatchStatus,
    totals: {
      invalid: row.invalidRows,
      rows: row.totalRows,
      valid: row.validRows,
    },
    updatedAt: row.updatedAt,
    version: row.version,
  });
}

function restoreRow(row: PersistedRow, currency: Currency): StagedRowRecord {
  return {
    amount:
      row.amountMinorUnits === null
        ? null
        : Money.fromMinorUnits(
            BigInt(row.amountMinorUnits.toFixed(0)),
            currency,
          ).toDecimal(),
    counterpartyName: row.counterpartyName,
    description: row.description,
    errors: restoreErrors(row.validationErrors),
    externalId: row.externalId,
    id: row.id,
    kind: row.kind as TransactionKind | null,
    occurredOn: row.occurredOn?.toISOString().slice(0, 10) ?? null,
    rowNumber: row.rowNumber,
  };
}

/**
 * `validation_errors` holds `{ code, field }` objects; rows staged before
 * US-072 hold bare codes. Both restore to the full error (with its action);
 * unknown entries are kept as an invalid row so nothing turns valid.
 */
function restoreErrors(value: Prisma.JsonValue): StagedRowError[] {
  if (!Array.isArray(value)) return [stagedRowError('invalid_row')];
  return value.map((entry) => {
    const object =
      typeof entry === 'object' && entry !== null && !Array.isArray(entry)
        ? entry
        : null;
    const code = object === null ? entry : object.code;
    if (!isStagedRowErrorCode(code)) return stagedRowError('invalid_row');
    const field = object?.field;
    return stagedRowError(
      code,
      isStagedRowErrorField(field) ? field : undefined,
    );
  });
}

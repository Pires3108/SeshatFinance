import {
  ImportBatchConflictError,
  type IdempotencyRequest,
  type ImportBatchRepository,
  type ImportConfirmationWrite,
  type ImportStagedRowPage,
  type ImportStagingCounts,
  type StagedRowRecord,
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
  type Transaction,
  type TransactionKind,
} from '@seshat/domain';

import { insertFinancialAuditEvents } from '../audit/index.js';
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
/** Up to 10 000 entries and audit events in one transaction. */
const CONFIRMATION_TIMEOUT_MILLISECONDS = 120_000;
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
    const currency = await this.batchCurrency(batchId, ownerId);
    if (currency === null) return { rows: [], totalCount: 0 };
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

  public async findRowForOwner(
    batchId: string,
    rowId: string,
    ownerId: string,
  ): Promise<StagedRowRecord | null> {
    const currency = await this.batchCurrency(batchId, ownerId);
    if (currency === null) return null;
    const row = await this.client.importStagedRow.findFirst({
      where: { batchId, id: rowId, ownerId },
    });
    return row === null ? null : restoreRow(row, currency);
  }

  public async listAllRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<readonly StagedRowRecord[]> {
    const currency = await this.batchCurrency(batchId, ownerId);
    if (currency === null) return [];
    const rows = await this.client.importStagedRow.findMany({
      orderBy: { rowNumber: 'asc' },
      where: { batchId, ownerId },
    });
    return rows.map((row) => restoreRow(row, currency));
  }

  public saveReviewedRow(
    batch: ImportBatch,
    expectedVersion: number,
    row: StagedRowRecord,
  ): Promise<boolean> {
    const value = batch.toSnapshot();
    const currency = batch.currency;
    return this.client.$transaction(async (client) => {
      const updated = await client.importBatch.updateMany({
        data: {
          invalidRows: value.totals.invalid,
          totalRows: value.totals.rows,
          updatedAt: value.updatedAt,
          validRows: value.totals.valid,
          version: value.version,
        },
        where: {
          id: value.id,
          ownerId: value.ownerId,
          status: 'preview',
          version: expectedVersion,
        },
      });
      if (updated.count !== 1) return false;
      const saved = await client.importStagedRow.updateMany({
        data: {
          excluded: row.excluded,
          ...(row.editedAt === null ? {} : editedColumns(row, currency)),
        },
        where: { batchId: value.id, id: row.id, ownerId: value.ownerId },
      });
      if (saved.count !== 1) throw new ImportBatchConflictError();
      return true;
    });
  }

  public async summarizeRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<ImportStagingCounts> {
    const [row] = await this.client.$queryRaw<
      {
        rows: number;
        valid: number;
        invalid: number;
        excluded: number;
        income: string;
        expense: string;
      }[]
    >`
      WITH effective AS (
        SELECT
          "excluded",
          jsonb_array_length("validation_errors") = 0 AS "valid",
          CASE WHEN "edited_at" IS NULL THEN "kind" ELSE "edited_kind" END AS "kind",
          CASE WHEN "edited_at" IS NULL THEN "amount_minor_units"
            ELSE "edited_amount_minor_units" END AS "amount"
        FROM "import_staged_rows"
        WHERE "batch_id" = ${batchId}::uuid AND "owner_id" = ${ownerId}::uuid
      )
      SELECT
        count(*)::int AS "rows",
        (count(*) FILTER (WHERE NOT "excluded" AND "valid"))::int AS "valid",
        (count(*) FILTER (WHERE NOT "excluded" AND NOT "valid"))::int AS "invalid",
        (count(*) FILTER (WHERE "excluded"))::int AS "excluded",
        COALESCE(sum("amount") FILTER (
          WHERE NOT "excluded" AND "valid" AND "kind" = 'income'), 0)::text AS "income",
        COALESCE(sum("amount") FILTER (
          WHERE NOT "excluded" AND "valid" AND "kind" = 'expense'), 0)::text AS "expense"
      FROM effective
    `;
    return {
      excluded: row?.excluded ?? 0,
      expenseMinorUnits: BigInt(row?.expense ?? '0'),
      incomeMinorUnits: BigInt(row?.income ?? '0'),
      invalid: row?.invalid ?? 0,
      rows: row?.rows ?? 0,
      valid: row?.valid ?? 0,
    };
  }

  public confirmImportAtomically(
    request: IdempotencyRequest,
    write: ImportConfirmationWrite,
    serialize: () => string,
  ): Promise<string> {
    const value = write.batch.toSnapshot();
    return this.client.$transaction(
      async (client) => {
        const replayed = await claimIdempotencyKey(client, request);
        if (replayed !== null) return replayed;
        // Row lock first: a concurrent confirmation or review waits here and
        // then finds another version, so entries are recorded once.
        const confirmed = await client.importBatch.updateMany({
          data: {
            confirmedAt: value.confirmedAt,
            status: value.status,
            updatedAt: value.updatedAt,
            version: value.version,
          },
          where: {
            id: value.id,
            ownerId: value.ownerId,
            status: 'preview',
            version: write.expectedVersion,
          },
        });
        if (confirmed.count !== 1) throw new ImportBatchConflictError();
        for (
          let start = 0;
          start < write.transactions.length;
          start += INSERT_CHUNK
        ) {
          await client.transaction.createMany({
            data: write.transactions
              .slice(start, start + INSERT_CHUNK)
              .map(({ externalId, transaction }) =>
                importedTransactionColumns(transaction, externalId, value.id),
              ),
          });
        }
        await insertFinancialAuditEvents(client, write.auditEvents);
        const response = serialize();
        await storeIdempotentResponse(client, request, response);
        return response;
      },
      { maxWait: 10_000, timeout: CONFIRMATION_TIMEOUT_MILLISECONDS },
    );
  }

  private async batchCurrency(
    batchId: string,
    ownerId: string,
  ): Promise<Currency | null> {
    const batch = await this.client.importBatch.findFirst({
      select: { currencyCode: true, currencyMinorUnitScale: true },
      where: { id: batchId, ownerId },
    });
    return batch === null
      ? null
      : Currency.create(batch.currencyCode, batch.currencyMinorUnitScale);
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
    confirmedAt: value.confirmedAt,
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
    amountMinorUnits: minorUnitsColumn(row.amount, currency),
    batchId,
    counterpartyName: row.counterpartyName,
    description: row.description,
    excluded: row.excluded,
    externalId: row.externalId,
    id: row.id,
    kind: row.kind,
    occurredOn: civilDateColumn(row.occurredOn),
    ownerId,
    rowNumber: row.rowNumber,
    validationErrors: row.errors.map(({ code, field }) => ({ code, field })),
  };
}

function restoreBatch(row: PersistedBatch): ImportBatch {
  return ImportBatch.restore({
    accountId: row.accountId,
    confirmedAt: row.confirmedAt,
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

/** Effective values: the edited ones once the row was edited (US-074). */
function restoreRow(row: PersistedRow, currency: Currency): StagedRowRecord {
  const edited = row.editedAt !== null;
  const amount = edited ? row.editedAmountMinorUnits : row.amountMinorUnits;
  const occurredOn = edited ? row.editedOccurredOn : row.occurredOn;
  return {
    amount:
      amount === null
        ? null
        : Money.fromMinorUnits(BigInt(amount.toFixed(0)), currency).toDecimal(),
    counterpartyName: edited
      ? row.editedCounterpartyName
      : row.counterpartyName,
    description: edited ? row.editedDescription : row.description,
    editedAt: row.editedAt,
    errors: restoreErrors(row.validationErrors),
    excluded: row.excluded,
    externalId: row.externalId,
    id: row.id,
    kind: (edited ? row.editedKind : row.kind) as TransactionKind | null,
    occurredOn: occurredOn?.toISOString().slice(0, 10) ?? null,
    rowNumber: row.rowNumber,
  };
}

/** The edited columns hold every effective value; originals are kept. */
function editedColumns(
  row: StagedRowRecord,
  currency: Currency,
): Prisma.ImportStagedRowUpdateManyMutationInput {
  return {
    editedAmountMinorUnits: minorUnitsColumn(row.amount, currency),
    editedAt: row.editedAt,
    editedCounterpartyName: row.counterpartyName,
    editedDescription: row.description,
    editedKind: row.kind,
    editedOccurredOn: civilDateColumn(row.occurredOn),
    validationErrors: row.errors.map(({ code, field }) => ({ code, field })),
  };
}

function minorUnitsColumn(
  amount: string | null,
  currency: Currency,
): string | null {
  return amount === null
    ? null
    : Money.fromDecimal(amount, currency).toMinorUnits().toString();
}

function civilDateColumn(date: string | null): Date | null {
  return date === null ? null : new Date(`${date}T00:00:00Z`);
}

/** An imported entry keeps its batch forever (INV-032). */
function importedTransactionColumns(
  transaction: Transaction,
  externalId: string | null,
  importBatchId: string,
): Prisma.TransactionCreateManyInput {
  const snapshot = transaction.toSnapshot();
  return {
    accountId: snapshot.accountId,
    amountMinorUnits: transaction.amount.toMinorUnits().toString(),
    archivedAt: snapshot.archivedAt,
    counterpartyId: null,
    counterpartyName: snapshot.counterpartyName ?? null,
    createdAt: snapshot.createdAt,
    currencyCode: snapshot.amount.currency.code,
    currencyMinorUnitScale: snapshot.amount.currency.minorUnitScale,
    description: snapshot.description,
    externalId,
    id: snapshot.id,
    importBatchId,
    kind: snapshot.kind,
    lifecycle: snapshot.lifecycle,
    observations: snapshot.observations,
    occurredAt: snapshot.occurredAt,
    ownerId: snapshot.ownerId,
    trashedAt: snapshot.trashedAt,
    updatedAt: snapshot.updatedAt,
    version: snapshot.version,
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

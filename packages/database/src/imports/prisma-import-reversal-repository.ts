import {
  ImportBatchConflictError,
  ImportReversalBlockedError,
  ImportReversalConfirmationError,
  type IdempotencyRequest,
  type ImportedEntry,
  type ImportReversalInspection,
  type ImportReversalRepository,
  type ImportReversalWrite,
  type TransactionDependency,
  type TransactionDependencySource,
} from '@seshat/application';
import type { ImportBatch } from '@seshat/domain';

import { reconciliationDependencies } from '../adjustments/transaction-dependencies.js';
import {
  insertFinancialAuditEvents,
  lockFinancialAuditChain,
} from '../audit/index.js';
import { cardSettlementDependencies } from '../cards/transaction-dependencies.js';
import { forecastRealizationDependencies } from '../forecasts/transaction-dependencies.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { goalContributionDependencies } from '../goals/transaction-dependencies.js';
import {
  claimIdempotencyKey,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';
import { investmentEventDependencies } from '../investments/transaction-dependencies.js';
import { databaseContention } from '../prisma/database-contention.js';
import { refundDependencies } from '../refunds/transaction-dependencies.js';
import {
  listImportedEntries,
  withdrawImportedEntries,
} from '../transactions/index.js';
import { transferDependencies } from '../transfers/transaction-dependencies.js';

/** Up to 10 000 entries and audit events in one transaction. */
const REVERSAL_TIMEOUT_MILLISECONDS = 120_000;

/** One source per module that can rest on an entry (ADR-055). */
const dependencySources: readonly ((
  client: Prisma.TransactionClient,
) => TransactionDependencySource)[] = [
  reconciliationDependencies,
  transferDependencies,
  refundDependencies,
  cardSettlementDependencies,
  goalContributionDependencies,
  investmentEventDependencies,
  forecastRealizationDependencies,
];

/**
 * Reverses a confirmed import batch (US-080, INV-033, INV-034). Other
 * modules answer for their own tables through TransactionDependencySource.
 */
export class PrismaImportReversalRepository implements ImportReversalRepository {
  public constructor(private readonly client: PrismaClient) {}

  public inspect(batch: ImportBatch): Promise<ImportReversalInspection> {
    return this.client.$transaction(
      async (client) => {
        const entries = await listImportedEntries(
          client,
          { batchId: batch.id, ownerId: batch.ownerId },
          { lock: false },
        );
        return {
          dependencies: await listDependencies(client, batch, entries),
          entries,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  public async reverseAtomically(
    request: IdempotencyRequest,
    write: ImportReversalWrite,
    serialize: Parameters<ImportReversalRepository['reverseAtomically']>[2],
  ): Promise<string> {
    const value = write.batch.toSnapshot();
    const scope = { batchId: value.id, ownerId: value.ownerId };
    try {
      // READ COMMITTED on purpose: the dependency check must see whatever
      // committed while this transaction waited for the locks below.
      return await this.client.$transaction(
        async (client) => {
          const replayed = await claimIdempotencyKey(client, request);
          if (replayed !== null) return replayed;
          const reversed = await client.importBatch.updateMany({
            data: {
              reversedAt: value.reversedAt,
              status: value.status,
              updatedAt: value.updatedAt,
              version: value.version,
            },
            where: {
              id: value.id,
              ownerId: value.ownerId,
              status: 'confirmed',
              version: write.expectedVersion,
            },
          });
          if (reversed.count !== 1) throw new ImportBatchConflictError();
          const entries = await listImportedEntries(client, scope, {
            lock: true,
          });
          // The locked entries keep every link of their own as it is now.
          refuseBlocked(await listDependencies(client, write.batch, entries));
          const remaining = remainingIds(entries);
          if (remaining.length !== write.confirmedCount) {
            throw new ImportReversalConfirmationError();
          }
          const withdrawn = await withdrawImportedEntries(
            client,
            scope,
            value.updatedAt,
          );
          if (withdrawn !== remaining.length) {
            throw new ImportBatchConflictError();
          }
          const events = write.auditEvents(remaining);
          // From here on the owner's other financial writes wait, so only
          // what needs the audit head runs under it: an adjustment rests on
          // the account, not on an entry, and is checked again.
          await lockFinancialAuditChain(client, value.ownerId);
          refuseBlocked(
            await listDependencies(client, write.batch, entries, [
              reconciliationDependencies,
            ]),
          );
          await insertFinancialAuditEvents(client, events);
          const response = serialize({
            alreadyEliminatedCount: entries.length - remaining.length,
            reversedCount: remaining.length,
          });
          await storeIdempotentResponse(client, request, response);
          return response;
        },
        { maxWait: 10_000, timeout: REVERSAL_TIMEOUT_MILLISECONDS },
      );
    } catch (error) {
      // A deadlock with another writer rolled everything back: retryable.
      if (databaseContention(error) === 'conflict') {
        throw new ImportBatchConflictError();
      }
      throw error;
    }
  }
}

function remainingIds(entries: readonly ImportedEntry[]): readonly string[] {
  return entries
    .filter((entry) => entry.state !== 'eliminated')
    .map((entry) => entry.id);
}

function refuseBlocked(dependencies: readonly TransactionDependency[]): void {
  if (dependencies.length > 0) {
    throw new ImportReversalBlockedError(dependencies);
  }
}

/** An eliminated entry has no effect left, so its old links do not block. */
async function listDependencies(
  client: Prisma.TransactionClient,
  batch: ImportBatch,
  entries: readonly ImportedEntry[],
  sources = dependencySources,
): Promise<readonly TransactionDependency[]> {
  const { accountId, confirmedAt, createdAt, ownerId } = batch.toSnapshot();
  const found: TransactionDependency[] = [];
  for (const source of sources) {
    found.push(
      ...(await source(client).listBlocking({
        accountId,
        ownerId,
        recordedSince: confirmedAt ?? createdAt,
        transactionIds: remainingIds(entries),
      })),
    );
  }
  return found;
}

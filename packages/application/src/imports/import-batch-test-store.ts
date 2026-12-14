import {
  Currency,
  ImportBatch,
  importsStagedRow,
  Money,
  type DuplicateTransactionRecord,
} from '@seshat/domain';

import {
  IdempotencyConflictError,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import { ImportDuplicatesChangedError } from './import-duplicates.js';
import type {
  ImportBatchRepository,
  ImportConfirmationWrite,
  ImportDuplicateRevision,
  ImportStagingCounts,
  StagedRowRecord,
} from './import-ports.js';
import { ImportBatchConflictError } from './manage-import-batch.js';

const brl = Currency.create('BRL', 2);

/** In-memory import batches for application tests (not exported). */
export class InMemoryImportBatches implements ImportBatchRepository {
  public readonly batches = new Map<string, ImportBatch>();
  public readonly rows = new Map<string, readonly StagedRowRecord[]>();
  public readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();
  public stageCalls = 0;
  public confirmCalls = 0;
  public failConfirmation = false;
  public readonly confirmed: ImportConfirmationWrite[] = [];
  /** Recorded entries by `owner:account`, for duplicate detection. */
  public readonly entries = new Map<string, DuplicateTransactionRecord[]>();

  public findDuplicateCandidates(
    ownerId: string,
    accountId: string,
  ): Promise<readonly DuplicateTransactionRecord[]> {
    return Promise.resolve([
      ...(this.entries.get(`${ownerId}:${accountId}`) ?? []),
    ]);
  }

  public saveDuplicateRevisions(
    batch: ImportBatch,
    expectedVersion: number,
    revisions: readonly ImportDuplicateRevision[],
  ): Promise<boolean> {
    const current = this.batches.get(batch.id);
    if (current?.version !== expectedVersion || current.status !== 'preview') {
      return Promise.resolve(false);
    }
    this.batches.set(batch.id, ImportBatch.restore(batch.toSnapshot()));
    this.applyRevisions(batch.id, revisions);
    return Promise.resolve(true);
  }

  private applyRevisions(
    batchId: string,
    revisions: readonly ImportDuplicateRevision[],
  ): void {
    const byRow = new Map(
      revisions.map((revision) => [revision.rowId, revision]),
    );
    this.rows.set(
      batchId,
      (this.rows.get(batchId) ?? []).map((stored) => {
        const revision = byRow.get(stored.id);
        return revision === undefined
          ? stored
          : { ...stored, duplicate: revision.duplicate };
      }),
    );
  }

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    const stored = this.responses.get(
      `${request.ownerId}:${request.operation}:${request.key}`,
    );
    if (stored === undefined) return Promise.resolve(null);
    if (stored.payload !== JSON.stringify(request.payload)) {
      return Promise.reject(new IdempotencyConflictError());
    }
    return Promise.resolve(stored.response);
  }

  public stageAtomically(
    request: IdempotencyRequest,
    batch: ImportBatch,
    rows: readonly StagedRowRecord[],
    serialize: (batch: ImportBatch) => string,
  ): Promise<string> {
    this.stageCalls += 1;
    const response = serialize(batch);
    this.batches.set(batch.id, ImportBatch.restore(batch.toSnapshot()));
    this.rows.set(batch.id, rows);
    this.responses.set(
      `${request.ownerId}:${request.operation}:${request.key}`,
      { payload: JSON.stringify(request.payload), response },
    );
    return Promise.resolve(response);
  }

  public findByIdForOwner(
    id: string,
    owner: string,
  ): Promise<ImportBatch | null> {
    const batch = this.batches.get(id);
    return Promise.resolve(
      batch?.ownerId === owner ? ImportBatch.restore(batch.toSnapshot()) : null,
    );
  }

  public listForOwner(
    owner: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<
    Readonly<{ batches: readonly ImportBatch[]; totalCount: number }>
  > {
    const owned = [...this.batches.values()].filter(
      (batch) => batch.ownerId === owner,
    );
    return Promise.resolve({
      batches: owned.slice(page.offset, page.offset + page.limit),
      totalCount: owned.length,
    });
  }

  public listRowsForOwner(
    batchId: string,
    owner: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<
    Readonly<{ rows: readonly StagedRowRecord[]; totalCount: number }>
  > {
    const rows =
      this.batches.get(batchId)?.ownerId === owner
        ? (this.rows.get(batchId) ?? [])
        : [];
    return Promise.resolve({
      rows: rows.slice(page.offset, page.offset + page.limit),
      totalCount: rows.length,
    });
  }

  public saveDiscarded(
    batch: ImportBatch,
    expectedVersion: number,
  ): Promise<boolean> {
    const current = this.batches.get(batch.id);
    if (current?.version !== expectedVersion) return Promise.resolve(false);
    this.batches.set(batch.id, ImportBatch.restore(batch.toSnapshot()));
    this.rows.delete(batch.id);
    return Promise.resolve(true);
  }

  public findStale(
    cutoff: Date,
    limit: number,
  ): Promise<readonly ImportBatch[]> {
    return Promise.resolve(
      [...this.batches.values()]
        .filter((batch) => {
          const snapshot = batch.toSnapshot();
          return (
            !['confirmed', 'discarded'].includes(snapshot.status) &&
            snapshot.updatedAt.getTime() < cutoff.getTime()
          );
        })
        .slice(0, limit)
        .map((batch) => ImportBatch.restore(batch.toSnapshot())),
    );
  }

  public findRowForOwner(
    batchId: string,
    rowId: string,
    owner: string,
  ): Promise<StagedRowRecord | null> {
    if (this.batches.get(batchId)?.ownerId !== owner) {
      return Promise.resolve(null);
    }
    const row = (this.rows.get(batchId) ?? []).find(({ id }) => id === rowId);
    return Promise.resolve(row ?? null);
  }

  public listAllRowsForOwner(
    batchId: string,
    owner: string,
  ): Promise<readonly StagedRowRecord[]> {
    return Promise.resolve(
      this.batches.get(batchId)?.ownerId === owner
        ? (this.rows.get(batchId) ?? [])
        : [],
    );
  }

  public saveReviewedRow(
    batch: ImportBatch,
    expectedVersion: number,
    row: StagedRowRecord,
    duplicates: readonly ImportDuplicateRevision[] = [],
  ): Promise<boolean> {
    const current = this.batches.get(batch.id);
    if (current?.version !== expectedVersion || current.status !== 'preview') {
      return Promise.resolve(false);
    }
    this.batches.set(batch.id, ImportBatch.restore(batch.toSnapshot()));
    this.rows.set(
      batch.id,
      (this.rows.get(batch.id) ?? []).map((stored) =>
        stored.id === row.id ? row : stored,
      ),
    );
    this.applyRevisions(batch.id, duplicates);
    return Promise.resolve(true);
  }

  public summarizeRowsForOwner(
    batchId: string,
    owner: string,
  ): Promise<ImportStagingCounts> {
    const batch = this.batches.get(batchId);
    const rows = batch?.ownerId === owner ? (this.rows.get(batchId) ?? []) : [];
    const included = rows.filter((row) => !row.excluded);
    const valid = included.filter((row) => row.errors.length === 0);
    const status = (value: 'exact' | 'suspected'): number =>
      included.filter((row) => row.duplicate?.evidence.status === value).length;
    const sum = (kind: 'income' | 'expense'): bigint =>
      valid
        .filter(
          (row) =>
            row.kind === kind &&
            row.amount !== null &&
            importsStagedRow(row.duplicate),
        )
        .reduce(
          (total, row) =>
            total +
            Money.fromDecimal(
              row.amount ?? '0',
              batch?.currency ?? brl,
            ).toMinorUnits(),
          0n,
        );
    return Promise.resolve({
      exactDuplicates: status('exact'),
      excluded: rows.length - included.length,
      expenseMinorUnits: sum('expense'),
      keptExisting: included.filter((row) => !importsStagedRow(row.duplicate))
        .length,
      suspectedDuplicates: status('suspected'),
      undecidedDuplicates: included.filter(
        (row) => row.duplicate?.decision === null,
      ).length,
      incomeMinorUnits: sum('income'),
      invalid: included.length - valid.length,
      rows: rows.length,
      valid: valid.length,
    });
  }

  public confirmImportAtomically(
    request: IdempotencyRequest,
    write: ImportConfirmationWrite,
    serialize: () => string,
  ): Promise<string> {
    this.confirmCalls += 1;
    const responseKey = `${request.ownerId}:${request.operation}:${request.key}`;
    const stored = this.responses.get(responseKey);
    if (stored !== undefined) return Promise.resolve(stored.response);
    const current = this.batches.get(write.batch.id);
    if (
      current?.version !== write.expectedVersion ||
      current.status !== 'preview'
    ) {
      return Promise.reject(new ImportBatchConflictError());
    }
    if (this.failConfirmation) {
      return Promise.reject(new Error('Synthetic confirmation failure.'));
    }
    const revalidation = write.duplicateRevalidation;
    if (revalidation !== undefined) {
      const revisions = revalidation.revise(
        this.entries.get(`${write.batch.ownerId}:${revalidation.accountId}`) ??
          [],
      );
      if (revisions.length > 0) {
        return Promise.reject(new ImportDuplicatesChangedError(revisions));
      }
    }
    this.batches.set(
      write.batch.id,
      ImportBatch.restore(write.batch.toSnapshot()),
    );
    this.confirmed.push(write);
    const response = serialize();
    this.responses.set(responseKey, {
      payload: JSON.stringify(request.payload),
      response,
    });
    return Promise.resolve(response);
  }
}

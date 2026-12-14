import {
  ImportBatchConflictError,
  ImportDuplicatesChangedError,
  type IdempotencyRequest,
  type ImportConfirmationWrite,
  type ImportDuplicateRevision,
  type ImportStagingCounts,
  type StagedRowRecord,
} from '@seshat/application';
import {
  ImportBatch,
  importsStagedRow,
  Money,
  type DuplicateTransactionRecord,
} from '@seshat/domain';

/**
 * The US-074 review and confirmation part of an in-memory import batch
 * repository, shared by the import HTTP specs.
 */
export abstract class InMemoryImportReview {
  public readonly batches = new Map<string, ImportBatch>();
  public readonly rows = new Map<string, readonly StagedRowRecord[]>();
  public readonly confirmations: ImportConfirmationWrite[] = [];
  protected readonly confirmResponses = new Map<string, string>();
  /** Recorded entries by `owner:account`, for duplicate detection (US-075). */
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

  public findRowForOwner(
    batchId: string,
    rowId: string,
    ownerId: string,
  ): Promise<StagedRowRecord | null> {
    if (this.batches.get(batchId)?.ownerId !== ownerId) {
      return Promise.resolve(null);
    }
    return Promise.resolve(
      (this.rows.get(batchId) ?? []).find((row) => row.id === rowId) ?? null,
    );
  }

  public listAllRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<readonly StagedRowRecord[]> {
    return Promise.resolve(
      this.batches.get(batchId)?.ownerId === ownerId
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
    ownerId: string,
  ): Promise<ImportStagingCounts> {
    const batch = this.batches.get(batchId);
    const rows =
      batch?.ownerId === ownerId ? (this.rows.get(batchId) ?? []) : [];
    const included = rows.filter((row) => !row.excluded);
    const valid = included.filter((row) => row.errors.length === 0);
    const status = (value: 'exact' | 'suspected'): number =>
      included.filter((row) => row.duplicate?.evidence.status === value).length;
    const sum = (kind: 'income' | 'expense'): bigint =>
      batch === undefined
        ? 0n
        : valid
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
                  batch.currency,
                ).toMinorUnits(),
              0n,
            );
    return Promise.resolve({
      exactDuplicates: status('exact'),
      excluded: rows.length - included.length,
      keptExisting: included.filter((row) => !importsStagedRow(row.duplicate))
        .length,
      suspectedDuplicates: status('suspected'),
      undecidedDuplicates: included.filter(
        (row) => row.duplicate?.decision === null,
      ).length,
      expenseMinorUnits: sum('expense'),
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
    const key = `${request.ownerId}:${request.operation}:${request.key}`;
    const stored = this.confirmResponses.get(key);
    if (stored !== undefined) return Promise.resolve(stored);
    const current = this.batches.get(write.batch.id);
    if (
      current?.version !== write.expectedVersion ||
      current.status !== 'preview'
    ) {
      return Promise.reject(new ImportBatchConflictError());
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
    this.confirmations.push(write);
    const response = serialize();
    this.confirmResponses.set(key, response);
    return Promise.resolve(response);
  }
}

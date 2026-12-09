import {
  ImportBatchConflictError,
  type IdempotencyRequest,
  type ImportConfirmationWrite,
  type ImportStagingCounts,
  type StagedRowRecord,
} from '@seshat/application';
import { ImportBatch, Money } from '@seshat/domain';

/**
 * The US-074 review and confirmation part of an in-memory import batch
 * repository, shared by the import HTTP specs.
 */
export abstract class InMemoryImportReview {
  public readonly batches = new Map<string, ImportBatch>();
  public readonly rows = new Map<string, readonly StagedRowRecord[]>();
  public readonly confirmations: ImportConfirmationWrite[] = [];
  protected readonly confirmResponses = new Map<string, string>();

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
    const sum = (kind: 'income' | 'expense'): bigint =>
      batch === undefined
        ? 0n
        : valid
            .filter((row) => row.kind === kind && row.amount !== null)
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
      excluded: rows.length - included.length,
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

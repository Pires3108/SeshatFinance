import { Currency, ImportBatch } from '@seshat/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  IdempotencyConflictError,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { TransactionDependency } from '../transactions/transaction-dependencies.js';
import {
  ImportBatchConflictError,
  ImportBatchNotFoundError,
} from './manage-import-batch.js';
import {
  GetImportReversalImpactUseCase,
  IMPORT_REVERSAL_DEPENDENCY_LIMIT,
  ImportBatchNotReversibleError,
  ImportReversalBlockedError,
  ImportReversalConfirmationError,
  ReverseImportBatchUseCase,
  type ImportedEntry,
  type ImportReversalInspection,
  type ImportReversalRepository,
  type ImportReversalWrite,
} from './reverse-import-batch.js';

const ownerId = 'owner-a';
const batchId = 'batch-1';
const key = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const otherKey = '1f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const now = new Date('2026-12-22T12:00:00.000Z');

function confirmedBatch(): ImportBatch {
  const at = new Date('2026-12-08T10:00:00.000Z');
  const batch = ImportBatch.receive({
    accountId: 'account-1',
    contentSha256: 'a'.repeat(64),
    currency: Currency.create('BRL', 2),
    fileName: 'extrato.csv',
    format: 'csv',
    id: batchId,
    ownerId,
    receivedAt: at,
  });
  batch.startValidation(at);
  batch.presentPreview({ invalid: 0, rows: 4, valid: 4 }, at);
  batch.confirm(at);
  return batch;
}

const entry = (
  id: string,
  state: ImportedEntry['state'] = 'active',
  edited = false,
): ImportedEntry => ({
  description: `Synthetic ${id}`,
  edited,
  id,
  occurredOn: '2026-11-30',
  state,
});

class ReversalStore implements ImportReversalRepository {
  public batch = confirmedBatch();
  public entries: ImportedEntry[] = [
    entry('t-1'),
    entry('t-2', 'archived'),
    entry('t-3', 'trashed'),
    entry('t-4', 'eliminated'),
  ];
  public dependencies: TransactionDependency[] = [];
  public readonly writes: ImportReversalWrite[] = [];
  public readonly audited: string[] = [];
  private readonly responses = new Map<string, readonly [string, string]>();

  public findByIdForOwner(
    id: string,
    owner: string,
  ): Promise<ImportBatch | null> {
    return Promise.resolve(
      id === batchId && owner === ownerId
        ? ImportBatch.restore(this.batch.toSnapshot())
        : null,
    );
  }

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    const stored = this.responses.get(`${request.ownerId}:${request.key}`);
    if (stored === undefined) return Promise.resolve(null);
    return stored[0] === JSON.stringify(request.payload)
      ? Promise.resolve(stored[1])
      : Promise.reject(new IdempotencyConflictError());
  }

  public inspect(): Promise<ImportReversalInspection> {
    return Promise.resolve({
      dependencies: this.dependencies,
      entries: this.entries,
    });
  }

  public reverseAtomically(
    request: IdempotencyRequest,
    write: ImportReversalWrite,
    serialize: Parameters<ImportReversalRepository['reverseAtomically']>[2],
  ): Promise<string> {
    if (this.dependencies.length > 0) {
      return Promise.reject(new ImportReversalBlockedError(this.dependencies));
    }
    const remaining = this.entries.filter(
      (item) => item.state !== 'eliminated',
    );
    if (remaining.length !== write.confirmedCount) {
      return Promise.reject(new ImportReversalConfirmationError());
    }
    for (const event of write.auditEvents(remaining.map(({ id }) => id))) {
      const { action, resourceId, resourceType } = event.toSnapshot();
      this.audited.push(`${action} ${resourceType} ${resourceId}`);
    }
    this.writes.push(write);
    this.batch = write.batch;
    const response = serialize({
      alreadyEliminatedCount: this.entries.length - remaining.length,
      reversedCount: remaining.length,
    });
    this.responses.set(`${request.ownerId}:${request.key}`, [
      JSON.stringify(request.payload),
      response,
    ]);
    return Promise.resolve(response);
  }
}

describe('import batch reversal (US-080, RF-080)', () => {
  let store: ReversalStore;
  let sequence: number;

  beforeEach(() => {
    store = new ReversalStore();
    sequence = 0;
  });

  const impact = (
    actorId = ownerId,
  ): ReturnType<GetImportReversalImpactUseCase['execute']> =>
    new GetImportReversalImpactUseCase(store, store).execute({
      actorId,
      batchId,
    });
  const reverse = (
    change: Partial<{
      actorId: string;
      confirmedCount: number;
      version: number;
      idempotencyKey: string;
    }> = {},
  ): ReturnType<ReverseImportBatchUseCase['execute']> =>
    new ReverseImportBatchUseCase(
      store,
      store,
      { now: () => now },
      {
        generate: () => {
          sequence += 1;
          return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
        },
      },
    ).execute({
      actorId: ownerId,
      batchId,
      confirmedCount: 3,
      idempotencyKey: key,
      version: 4,
      ...change,
    });

  it('counts the entries by state before the decision', async () => {
    expect(await impact()).toMatchObject({
      dependencies: { items: [], totalCount: 0 },
      entries: {
        active: 1,
        archived: 1,
        eliminated: 1,
        toReverse: 3,
        totalCount: 4,
        trashed: 1,
      },
      reversible: true,
    });
  });

  it('counts the edited entries that would be withdrawn, not the eliminated ones', async () => {
    expect((await impact()).entries.editedCount).toBe(0);
    store.entries = [
      entry('t-1', 'active', true),
      entry('t-2', 'archived'),
      entry('t-3', 'trashed', true),
      entry('t-4', 'eliminated', true),
    ];
    expect((await impact()).entries).toMatchObject({
      editedCount: 2,
      toReverse: 3,
    });
  });

  it('refuses a count that is not the entries to withdraw and keeps the key free', async () => {
    for (const confirmedCount of [0, 2, 4]) {
      await expect(reverse({ confirmedCount })).rejects.toBeInstanceOf(
        ImportReversalConfirmationError,
      );
    }
    expect(store.writes).toEqual([]);
    expect(store.audited).toEqual([]);
    expect(await reverse()).toMatchObject({ reversedCount: 3 });
    // The confirmed count is part of the request that a retry must repeat.
    await expect(reverse({ confirmedCount: 2 })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it('lists each dependency with its entry, or none for the account balance', async () => {
    store.dependencies = [
      {
        dependentEntry: { id: 't-9', occurredOn: '2026-12-01' },
        kind: 'refund',
        resourceId: 'refund-1',
        transactionId: 't-1',
      },
      {
        dependentEntry: { id: 't-8', occurredOn: '2026-12-02' },
        kind: 'reconciliation',
        resourceId: 'adj-1',
        transactionId: null,
      },
    ];
    expect(await impact()).toMatchObject({
      dependencies: {
        items: [
          {
            dependentEntry: { id: 't-9', occurredOn: '2026-12-01' },
            entry: {
              description: 'Synthetic t-1',
              id: 't-1',
              occurredOn: '2026-11-30',
            },
            kind: 'refund',
            resourceId: 'refund-1',
          },
          {
            dependentEntry: { id: 't-8', occurredOn: '2026-12-02' },
            entry: null,
            kind: 'reconciliation',
            resourceId: 'adj-1',
          },
        ],
        totalCount: 2,
      },
      reversible: false,
    });
  });

  it('bounds the list and keeps the exact total', async () => {
    store.dependencies = Array.from({ length: 130 }, (_, index) => ({
      dependentEntry: null,
      kind: 'refund' as const,
      resourceId: `refund-${String(index)}`,
      transactionId: 't-1',
    }));
    const { dependencies } = await impact();
    expect(dependencies.items).toHaveLength(IMPORT_REVERSAL_DEPENDENCY_LIMIT);
    expect(dependencies.totalCount).toBe(130);
  });

  it('reverses the batch once and audits each withdrawn entry and the batch', async () => {
    const result = await reverse();
    expect(result).toMatchObject({
      alreadyEliminatedCount: 1,
      reversedCount: 3,
    });
    expect(result.batch.toSnapshot()).toMatchObject({
      reversedAt: now,
      status: 'reversed',
      version: 5,
    });
    expect(store.audited).toEqual([
      'eliminated transaction t-1',
      'eliminated transaction t-2',
      'eliminated transaction t-3',
      'updated import-batch batch-1',
    ]);
  });

  it('returns the original result to a retry and refuses another key', async () => {
    const original = await reverse();
    const retry = await reverse();
    expect(retry.batch.toSnapshot()).toEqual(original.batch.toSnapshot());
    expect(retry.reversedCount).toBe(3);
    expect(store.writes).toHaveLength(1);
    await expect(reverse({ version: 5 })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    await expect(
      reverse({ idempotencyKey: otherKey, version: 5 }),
    ).rejects.toBeInstanceOf(ImportBatchNotReversibleError);
    await expect(impact()).rejects.toBeInstanceOf(
      ImportBatchNotReversibleError,
    );
  });

  it('returns the original result when the same key commits between the two reads', async () => {
    const original = await reverse();
    let reads = 0;
    const read = store.findIdempotentResponse.bind(store);
    store.findIdempotentResponse = (request) => {
      reads += 1;
      return reads === 1 ? Promise.resolve(null) : read(request);
    };
    const retry = await reverse();
    expect(reads).toBe(2);
    expect(retry.batch.toSnapshot()).toEqual(original.batch.toSnapshot());
    expect(store.writes).toHaveLength(1);
  });

  it('refuses a blocked, stale, foreign or unconfirmed batch without writing', async () => {
    await expect(reverse({ version: 3 })).rejects.toBeInstanceOf(
      ImportBatchConflictError,
    );
    await expect(reverse({ actorId: 'owner-b' })).rejects.toBeInstanceOf(
      ImportBatchNotFoundError,
    );
    await expect(impact('owner-b')).rejects.toBeInstanceOf(
      ImportBatchNotFoundError,
    );
    store.dependencies = [
      {
        dependentEntry: null,
        kind: 'transfer',
        resourceId: 'transfer-1',
        transactionId: 't-1',
      },
    ];
    await expect(reverse()).rejects.toMatchObject({
      dependencies: store.dependencies,
      name: 'ImportReversalBlockedError',
    });
    store.batch = ImportBatch.receive({
      accountId: 'account-1',
      contentSha256: 'a'.repeat(64),
      currency: Currency.create('BRL', 2),
      fileName: 'extrato.csv',
      format: 'csv',
      id: batchId,
      ownerId,
      receivedAt: now,
    });
    await expect(reverse({ version: 1 })).rejects.toBeInstanceOf(
      ImportBatchNotReversibleError,
    );
    expect(store.writes).toEqual([]);
  });
});

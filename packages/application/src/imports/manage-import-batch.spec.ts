import { Currency, ImportBatch, type RawStatementRow } from '@seshat/domain';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  IdempotencyConflictError,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type {
  ImportBatchRepository,
  ImportFileInspection,
  StagedRowRecord,
  StatementParseResult,
} from './import-ports.js';
import {
  CreateImportBatchUseCase,
  DiscardOwnedImportBatchUseCase,
  GetOwnedImportBatchUseCase,
  ImportAccountUnavailableError,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  ImportFileRejectedError,
  ImportFileTooLargeError,
  ImportFormatUnavailableError,
  ImportRowLimitExceededError,
  ListOwnedImportBatchesUseCase,
  OwnedImportAccountDirectory,
  PurgeAbandonedImportStagingUseCase,
  StatementParserRegistry,
} from './manage-import-batch.js';

const ownerId = 'owner-a';
const otherId = 'owner-b';
const accountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const key = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const brl = Currency.create('BRL', 2);
const bytes = new TextEncoder().encode('data,descricao,valor\n');

class InMemoryImportBatches implements ImportBatchRepository {
  public readonly batches = new Map<string, ImportBatch>();
  public readonly rows = new Map<string, readonly StagedRowRecord[]>();
  public readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();
  public stageCalls = 0;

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
}

const rows = (count: number): RawStatementRow[] =>
  Array.from({ length: count }, (_, index) => ({
    amount: index === 1 ? 'abc' : '-10.5',
    date: '2026-11-30',
    description: `Synthetic row ${String(index + 1)}`,
    rowNumber: index + 1,
  }));

describe('import batch use cases (US-071)', () => {
  let now: Date;
  let repository: InMemoryImportBatches;
  let inspection: ImportFileInspection;
  let parsed: StatementParseResult;
  let parseCalls: number;
  let sequence: number;

  const create = (
    accounts = new OwnedImportAccountDirectory({
      execute: (id: string, actor: string) =>
        Promise.resolve(
          id === accountId && actor === ownerId
            ? ({
                initialBalance: { currency: brl },
                lifecycle: 'active',
              } as never)
            : null,
        ),
    }),
    registry = new StatementParserRegistry([
      {
        format: 'csv',
        parse: () => {
          parseCalls += 1;
          return parsed;
        },
      },
    ]),
  ): CreateImportBatchUseCase =>
    new CreateImportBatchUseCase(
      repository,
      accounts,
      { inspect: () => inspection },
      registry,
      { sha256Hex: () => 'b'.repeat(64) },
      { now: () => now },
      {
        generate: (): string => {
          sequence += 1;
          return `id-${String(sequence)}`;
        },
      },
    );
  const command = {
    accountId,
    actorId: ownerId,
    bytes,
    fileName: 'C:\\pasta\\extrato.csv',
    idempotencyKey: key,
  };

  beforeEach(() => {
    now = new Date('2026-12-08T10:00:00.000Z');
    repository = new InMemoryImportBatches();
    inspection = { format: 'csv', ok: true };
    parsed = { ok: true, rows: rows(3) };
    parseCalls = 0;
    sequence = 0;
  });

  it('stages validated rows in preview without the original file', async () => {
    const batch = await create().execute(command);
    expect(batch.toSnapshot()).toMatchObject({
      accountId,
      contentSha256: 'b'.repeat(64),
      fileName: 'extrato.csv',
      format: 'csv',
      ownerId,
      status: 'preview',
      totals: { invalid: 1, rows: 3, valid: 2 },
    });
    const staged = repository.rows.get(batch.id) ?? [];
    expect(staged).toHaveLength(3);
    expect(staged[0]).toMatchObject({
      amount: '10.50',
      kind: 'expense',
      occurredOn: '2026-11-30',
    });
    expect(staged[1]?.errors).toEqual([
      { action: 'fix_format', code: 'invalid_amount', field: 'amount' },
    ]);
  });

  it('replays the same key without parsing or staging twice', async () => {
    const first = await create().execute(command);
    const second = await create().execute(command);
    expect(second.id).toBe(first.id);
    expect(repository.stageCalls).toBe(1);
    expect(parseCalls).toBe(1);
    expect(repository.batches.size).toBe(1);
  });

  it('rejects a reused key with another file', async () => {
    await create().execute(command);
    const other = new CreateImportBatchUseCase(
      repository,
      { activeAccountCurrency: () => Promise.resolve(brl) },
      { inspect: () => inspection },
      new StatementParserRegistry([{ format: 'csv', parse: () => parsed }]),
      { sha256Hex: () => 'c'.repeat(64) },
      { now: () => now },
      { generate: () => 'other-id' },
    );
    await expect(other.execute(command)).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it('records a failed batch for unreadable content', async () => {
    parsed = { ok: false, reason: 'unrecognized_layout' };
    const batch = await create().execute(command);
    expect(batch.toSnapshot()).toMatchObject({
      failureCode: 'unrecognized_layout',
      status: 'failed',
    });
    expect(repository.rows.get(batch.id)).toEqual([]);
  });

  it('fails a batch with no data rows', async () => {
    parsed = { ok: true, rows: [] };
    expect((await create().execute(command)).toSnapshot()).toMatchObject({
      failureCode: 'no_rows',
      status: 'failed',
    });
  });

  it('rejects files over the limits without recording a batch', async () => {
    await expect(
      create().execute({
        ...command,
        bytes: new Uint8Array(5 * 1024 * 1024 + 1),
      }),
    ).rejects.toBeInstanceOf(ImportFileTooLargeError);
    parsed = { ok: false, reason: 'too_many_rows' };
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportRowLimitExceededError,
    );
    parsed = { ok: true, rows: rows(10_001) };
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportRowLimitExceededError,
    );
    expect(repository.batches.size).toBe(0);
  });

  it('rejects a file whose real type does not match', async () => {
    inspection = { ok: false, reason: 'signature_mismatch' };
    await expect(create().execute(command)).rejects.toMatchObject({
      reason: 'signature_mismatch',
    });
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportFileRejectedError,
    );
    expect(repository.batches.size).toBe(0);
  });

  it('rejects a format without a parser yet', async () => {
    inspection = { format: 'ofx', ok: true };
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportFormatUnavailableError,
    );
  });

  it('requires an active account owned by the holder', async () => {
    await expect(
      create().execute({ ...command, actorId: otherId }),
    ).rejects.toBeInstanceOf(ImportAccountUnavailableError);
    const archived = new OwnedImportAccountDirectory({
      execute: () =>
        Promise.resolve({
          initialBalance: { currency: brl },
          lifecycle: 'archived',
        } as never),
    });
    await expect(create(archived).execute(command)).rejects.toBeInstanceOf(
      ImportAccountUnavailableError,
    );
    expect(repository.batches.size).toBe(0);
  });

  it('reads owned batches with paginated rows and hides other owners', async () => {
    const batch = await create().execute(command);
    const details = await new GetOwnedImportBatchUseCase(repository).execute({
      actorId: ownerId,
      batchId: batch.id,
      limit: 2,
      offset: 1,
    });
    expect(details.rows.totalCount).toBe(3);
    expect(details.rows.rows.map((row) => row.rowNumber)).toEqual([2, 3]);
    await expect(
      new GetOwnedImportBatchUseCase(repository).execute({
        actorId: otherId,
        batchId: batch.id,
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    const list = await new ListOwnedImportBatchesUseCase(repository).execute({
      actorId: otherId,
      limit: 1000,
    });
    expect(list).toMatchObject({ limit: 200, totalCount: 0 });
  });

  it('discards an owned batch and deletes its staged rows', async () => {
    const batch = await create().execute(command);
    const discard = new DiscardOwnedImportBatchUseCase(repository, {
      now: () => now,
    });
    await expect(
      discard.execute({ actorId: otherId, batchId: batch.id }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    const discarded = await discard.execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(discarded.status).toBe('discarded');
    expect(repository.rows.has(batch.id)).toBe(false);
  });

  it('reports a concurrent change on discard', async () => {
    const batch = await create().execute(command);
    vi.spyOn(repository, 'saveDiscarded').mockResolvedValue(false);
    const discard = new DiscardOwnedImportBatchUseCase(repository, {
      now: () => now,
    });
    await expect(
      discard.execute({ actorId: ownerId, batchId: batch.id }),
    ).rejects.toBeInstanceOf(ImportBatchConflictError);
  });

  it('purges unconfirmed staging older than seven days', async () => {
    const batch = await create().execute(command);
    const purge = new PurgeAbandonedImportStagingUseCase(repository, {
      now: () => now,
    });
    now = new Date('2026-12-14T10:00:00.000Z');
    expect(await purge.execute()).toEqual({ pages: 1, purged: 0, skipped: 0 });
    now = new Date('2026-12-15T10:00:01.000Z');
    expect(await purge.execute()).toEqual({ pages: 1, purged: 1, skipped: 0 });
    expect(repository.rows.has(batch.id)).toBe(false);
    expect(repository.batches.get(batch.id)?.status).toBe('discarded');
  });

  async function staleBatches(count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      await create().execute({
        ...command,
        idempotencyKey: `0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a${String(index).padStart(2, '0')}`,
      });
    }
    now = new Date('2026-12-20T00:00:00.000Z');
  }

  it('keeps purging while pages are full', async () => {
    await staleBatches(5);
    const purge = new PurgeAbandonedImportStagingUseCase(
      repository,
      { now: () => now },
      { pageSize: 2 },
    );
    expect(await purge.execute()).toEqual({ pages: 3, purged: 5, skipped: 0 });
    expect(repository.rows.size).toBe(0);
  });

  it('stops at the per-run page cap and resumes on the next run', async () => {
    await staleBatches(5);
    const purge = new PurgeAbandonedImportStagingUseCase(
      repository,
      { now: () => now },
      { maxPages: 2, pageSize: 2 },
    );
    expect(await purge.execute()).toEqual({ pages: 2, purged: 4, skipped: 0 });
    expect(await purge.execute()).toEqual({ pages: 1, purged: 1, skipped: 0 });
  });

  it('stops when a full page makes no progress', async () => {
    await staleBatches(2);
    const purge = new PurgeAbandonedImportStagingUseCase(
      {
        findStale: (cutoff, limit) => repository.findStale(cutoff, limit),
        saveDiscarded: () => Promise.resolve(false),
      },
      { now: () => now },
      { pageSize: 2 },
    );
    expect(await purge.execute()).toEqual({ pages: 1, purged: 0, skipped: 2 });
  });
});

import {
  IdempotencyConflictError,
  ImportReversalBlockedError,
  ImportReversalConfirmationError,
  ResolveAuthenticatedActorUseCase,
  type IdempotencyRequest,
  type ImportedEntry,
  type ImportReversalInspection,
  type ImportReversalRepository,
  type ImportReversalWrite,
  type TransactionDependency,
} from '@seshat/application';
import { Currency, ImportBatch } from '@seshat/domain';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { LazyImportBatchRepository } from '../src/imports/lazy-import-batch-repository.js';
import { LazyImportReversalRepository } from '../src/imports/lazy-import-reversal-repository.js';
import { configureApplication } from '../src/platform/configure-application.js';

const ownerA = '11111111-1111-4111-8111-111111111111';
const ownerB = '22222222-2222-4222-8222-222222222222';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const batchId = '3a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const entryId = '4a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const refundId = '8a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const refundEntryId = '9a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const key = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const otherKey = '6b8d2f3e-4c5a-4b7f-9e0d-1f2a3b4c5d6e';

class InMemoryReversals implements ImportReversalRepository {
  public batch: ImportBatch;
  public dependencies: TransactionDependency[] = [];
  public writes = 0;
  private readonly entries: readonly ImportedEntry[] = [
    {
      description: 'Synthetic market',
      edited: true,
      id: entryId,
      occurredOn: '2026-11-30',
      state: 'active',
    },
  ];
  private readonly responses = new Map<string, readonly [string, string]>();

  public constructor() {
    const at = new Date('2026-12-08T10:00:00.000Z');
    this.batch = ImportBatch.receive({
      accountId: accountA,
      contentSha256: 'a'.repeat(64),
      currency: Currency.create('BRL', 2),
      fileName: 'extrato.csv',
      format: 'csv',
      id: batchId,
      ownerId: ownerA,
      receivedAt: at,
    });
    this.batch.startValidation(at);
    this.batch.presentPreview({ invalid: 0, rows: 1, valid: 1 }, at);
    this.batch.confirm(at);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportBatch | null> {
    return Promise.resolve(
      id === batchId && ownerId === ownerA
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
    if (write.confirmedCount !== this.entries.length) {
      return Promise.reject(new ImportReversalConfirmationError());
    }
    this.writes += 1;
    this.batch = write.batch;
    const response = serialize({ alreadyEliminatedCount: 0, reversedCount: 1 });
    this.responses.set(`${request.ownerId}:${request.key}`, [
      JSON.stringify(request.payload),
      response,
    ]);
    return Promise.resolve(response);
  }
}

describe('US-080 import batch reversal (HTTP)', () => {
  let app: NestFastifyApplication;
  let store: InMemoryReversals;

  beforeEach(async (): Promise<void> => {
    store = new InMemoryReversals();
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue({
        execute: vi.fn((token: string) =>
          Promise.resolve({ id: token === 'token-b' ? ownerB : ownerA }),
        ),
      })
      .overrideProvider(LazyImportBatchRepository)
      .useValue(store)
      .overrideProvider(LazyImportReversalRepository)
      .useValue(store)
      .compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    configureApplication(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async (): Promise<void> => {
    await app.close();
  });

  const impact = (
    token = 'token-a',
  ): ReturnType<NestFastifyApplication['inject']> =>
    app.inject({
      headers: { authorization: `Bearer ${token}` },
      method: 'GET',
      url: `/api/v1/imports/${batchId}/reversal-impact`,
    });

  const reverse = (
    options: Readonly<{
      key?: string | null;
      token?: string;
      payload?: Record<string, unknown>;
    }> = {},
  ): ReturnType<NestFastifyApplication['inject']> => {
    const header = options.key === undefined ? key : options.key;
    return app.inject({
      headers: {
        authorization: `Bearer ${options.token ?? 'token-a'}`,
        ...(header === null ? {} : { 'idempotency-key': header }),
      },
      method: 'POST',
      payload: options.payload ?? { confirmedCount: 1, version: 4 },
      url: `/api/v1/imports/${batchId}/reverse`,
    });
  };

  it('shows the impact, reverses once and replays a retry', async () => {
    const preview = await impact();
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      batch: {
        id: batchId,
        reversedAt: null,
        status: 'confirmed',
        version: 4,
      },
      dependencies: { items: [], totalCount: 0 },
      entries: {
        active: 1,
        archived: 0,
        editedCount: 1,
        eliminated: 0,
        toReverse: 1,
        totalCount: 1,
        trashed: 0,
      },
      reversible: true,
    });

    const reversed = await reverse();
    expect(reversed.statusCode).toBe(200);
    expect(reversed.json()).toMatchObject({
      alreadyEliminatedCount: 0,
      batch: {
        reversedAt: expect.any(String) as unknown,
        status: 'reversed',
        version: 5,
      },
      reversedCount: 1,
    });
    const retry = await reverse();
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(reversed.json());
    expect(store.writes).toBe(1);

    const reused = await reverse({
      payload: { confirmedCount: 1, version: 5 },
    });
    expect(reused.statusCode).toBe(409);
    for (const response of [
      await reverse({
        key: otherKey,
        payload: { confirmedCount: 1, version: 5 },
      }),
      await impact(),
    ]) {
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        error: { code: 'IMPORT_BATCH_NOT_REVERSIBLE' },
      });
    }
  });

  it('refuses a count that does not match and accepts the right one with the same key', async () => {
    const refused = await reverse({
      payload: { confirmedCount: 2, version: 4 },
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_COUNT_MISMATCH' },
    });
    expect(store.writes).toBe(0);
    expect((await reverse()).statusCode).toBe(200);
    expect(store.writes).toBe(1);
  });

  it('lists the blocking links and refuses the reversal without exposing them in the error', async () => {
    store.dependencies = [
      {
        dependentEntry: { id: refundEntryId, occurredOn: '2026-12-02' },
        kind: 'refund',
        resourceId: refundId,
        transactionId: entryId,
      },
    ];
    expect((await impact()).json()).toMatchObject({
      dependencies: {
        items: [
          {
            dependentEntry: { id: refundEntryId, occurredOn: '2026-12-02' },
            entry: {
              description: 'Synthetic market',
              id: entryId,
              occurredOn: '2026-11-30',
            },
            kind: 'refund',
            resourceId: refundId,
          },
        ],
        totalCount: 1,
      },
      reversible: false,
    });
    const refused = await reverse();
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_HAS_DEPENDENCIES' },
    });
    expect(refused.body).not.toContain('Synthetic market');
    expect(store.writes).toBe(0);
  });

  it('hides the batch of another owner and validates the request', async () => {
    expect((await impact('token-b')).statusCode).toBe(404);
    expect((await reverse({ token: 'token-b' })).statusCode).toBe(404);
    expect((await reverse({ key: null })).statusCode).toBe(400);
    for (const payload of [
      {},
      { version: 4 },
      { confirmedCount: 1 },
      { confirmedCount: -1, version: 4 },
      { confirmedCount: 1.5, version: 4 },
      { confirmedCount: '1', version: 4 },
      { confirmedCount: 1, force: true, version: 4 },
    ]) {
      expect((await reverse({ payload })).statusCode).toBe(400);
    }
    const stale = await reverse({
      payload: { confirmedCount: 1, version: 3 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_VERSION_CONFLICT' },
    });
    expect(store.writes).toBe(0);
  });
});

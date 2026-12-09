import {
  GetOwnedAccountUseCase,
  IdempotencyConflictError,
  ResolveAuthenticatedActorUseCase,
  type IdempotencyRequest,
  type ImportBatchRepository,
  type StagedRowRecord,
} from '@seshat/application';
import {
  Currency,
  ImportBatch,
  type DuplicateTransactionRecord,
} from '@seshat/domain';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { LazyImportBatchRepository } from '../src/imports/lazy-import-batch-repository.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { LazyUserProfileRepository } from '../src/users/lazy-user-profile-repository.js';
import { InMemoryImportReview } from './support/in-memory-import-review.js';

const ownerA = '11111111-1111-4111-8111-111111111111';
const ownerB = '22222222-2222-4222-8222-222222222222';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const uploadKey = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const entryId = '3d2c7a54-73fe-49a3-b0ea-19034bf22bb0';
const foreignId = '4d2c7a54-73fe-49a3-b0ea-19034bf22bb1';
const csv =
  'id;data;descricao;valor\nFIT-1;30/11/2026;Synthetic market;-82,35\n;29/11/2026;Padaria  SINTÉTICA;-12,00\n;29/11/2026;padaria sintetica;-12,00\n;01/12/2026;Synthetic salary;1.500,00\n';

function multipart(file: Buffer): {
  payload: Buffer;
  headers: Record<string, string>;
} {
  const boundary = '----seshat-synthetic-boundary';
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="accountId"\r\n\r\n${accountA}\r\n`,
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="extrato.csv"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload,
  };
}

class InMemoryImportBatches
  extends InMemoryImportReview
  implements ImportBatchRepository
{
  private readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    const key = `${request.ownerId}:${request.operation}:${request.key}`;
    const stored = this.responses.get(key);
    if (stored !== undefined) {
      return stored.payload === JSON.stringify(request.payload)
        ? Promise.resolve(stored.response)
        : Promise.reject(new IdempotencyConflictError());
    }
    return Promise.resolve(this.confirmResponses.get(key) ?? null);
  }

  public override confirmImportAtomically(
    ...args: Parameters<InMemoryImportReview['confirmImportAtomically']>
  ): Promise<string> {
    const [request] = args;
    return super.confirmImportAtomically(...args).then((response) => {
      this.responses.set(
        `${request.ownerId}:${request.operation}:${request.key}`,
        { payload: JSON.stringify(request.payload), response },
      );
      return response;
    });
  }

  public stageAtomically(
    request: IdempotencyRequest,
    batch: ImportBatch,
    rows: readonly StagedRowRecord[],
    serialize: (batch: ImportBatch) => string,
  ): Promise<string> {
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
    ownerId: string,
  ): Promise<ImportBatch | null> {
    const batch = this.batches.get(id);
    return Promise.resolve(
      batch?.ownerId === ownerId
        ? ImportBatch.restore(batch.toSnapshot())
        : null,
    );
  }

  public listForOwner(): Promise<
    Readonly<{ batches: readonly ImportBatch[]; totalCount: number }>
  > {
    return Promise.resolve({ batches: [], totalCount: 0 });
  }

  public listRowsForOwner(
    batchId: string,
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<
    Readonly<{ rows: readonly StagedRowRecord[]; totalCount: number }>
  > {
    const rows =
      this.batches.get(batchId)?.ownerId === ownerId
        ? (this.rows.get(batchId) ?? [])
        : [];
    return Promise.resolve({
      rows: rows.slice(page.offset, page.offset + page.limit),
      totalCount: rows.length,
    });
  }

  public saveDiscarded(): Promise<boolean> {
    return Promise.resolve(false);
  }

  public findStale(): Promise<readonly ImportBatch[]> {
    return Promise.resolve([]);
  }
}

type BatchBody = Readonly<{ id: string; status: string; version: number }>;
type RowBody = Readonly<{
  id: string;
  rowNumber: number;
  duplicate: Readonly<{
    status: string;
    decision: string | null;
    evidence: Readonly<{ candidate: Record<string, unknown> }>;
  }> | null;
}>;
type Review = Readonly<{
  batch: BatchBody;
  row: RowBody;
  summary: Record<string, unknown>;
}>;

function recorded(
  values: Partial<DuplicateTransactionRecord> = {},
): DuplicateTransactionRecord {
  return {
    amount: '82.35',
    counterpartyName: 'Synthetic store',
    currencyCode: 'BRL',
    description: 'SYNTHETIC market',
    externalId: null,
    id: entryId,
    kind: 'expense',
    occurredOn: '2026-11-30',
    updatedAt: '2026-11-30T15:00:00.000Z',
    version: 1,
    ...values,
  };
}

describe('US-075 assisted duplicate detection (HTTP)', () => {
  let app: NestFastifyApplication;
  let batches: InMemoryImportBatches;
  let keys: number;
  const actor = {
    execute: vi.fn<ResolveAuthenticatedActorUseCase['execute']>(),
  };
  const accounts = { execute: vi.fn<GetOwnedAccountUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    batches = new InMemoryImportBatches();
    keys = 0;
    batches.entries.set(`${ownerA}:${accountA}`, [recorded()]);
    // Another owner's entry with the very same values is never compared.
    batches.entries.set(`${ownerB}:${accountA}`, [
      recorded({
        amount: '1500.00',
        description: 'Synthetic salary',
        id: foreignId,
        kind: 'income',
        occurredOn: '2026-12-01',
      }),
    ]);
    actor.execute.mockReset();
    actor.execute.mockImplementation((token: string) =>
      Promise.resolve({ id: token === 'token-b' ? ownerB : ownerA } as never),
    );
    accounts.execute.mockReset();
    accounts.execute.mockImplementation((accountId: string, actorId: string) =>
      Promise.resolve(
        accountId === accountA && actorId === ownerA
          ? ({
              initialBalance: { currency: Currency.create('BRL', 2) },
              lifecycle: 'active',
            } as never)
          : null,
      ),
    );
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(actor)
      .overrideProvider(GetOwnedAccountUseCase)
      .useValue(accounts)
      .overrideProvider(LazyImportBatchRepository)
      .useValue(batches)
      .overrideProvider(LazyUserProfileRepository)
      .useValue({ findById: () => Promise.resolve(null) })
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

  const auth = (token = 'token-a'): Record<string, string> => ({
    authorization: `Bearer ${token}`,
  });
  const nextKey = (): string => {
    keys += 1;
    return `5a7c1e2d-3b4f-4a6e-8d9c-${String(keys).padStart(12, '0')}`;
  };

  async function staged(): Promise<
    Readonly<{ batch: BatchBody; rows: readonly RowBody[]; summary: unknown }>
  > {
    const body = multipart(Buffer.from(csv));
    const created = await app.inject({
      headers: { ...body.headers, ...auth(), 'idempotency-key': uploadKey },
      method: 'POST',
      payload: body.payload,
      url: '/api/v1/imports',
    });
    expect(created.statusCode).toBe(201);
    const batch = created.json<BatchBody>();
    const details = await app.inject({
      headers: auth(),
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    const json = details.json<{
      batch: BatchBody;
      rows: { items: RowBody[] };
      summary: unknown;
    }>();
    return { batch: json.batch, rows: json.rows.items, summary: json.summary };
  }

  function decide(
    batchId: string,
    rowId: string,
    payload: Record<string, unknown>,
    token = 'token-a',
  ): ReturnType<NestFastifyApplication['inject']> {
    return app.inject({
      headers: auth(token),
      method: 'POST',
      payload,
      url: `/api/v1/imports/${batchId}/rows/${rowId}/duplicate-decision`,
    });
  }

  function confirm(
    batchId: string,
    version: number,
  ): ReturnType<NestFastifyApplication['inject']> {
    return app.inject({
      headers: { ...auth(), 'idempotency-key': nextKey() },
      method: 'POST',
      payload: { version },
      url: `/api/v1/imports/${batchId}/confirm`,
    });
  }

  function rowOf(rows: readonly RowBody[], rowNumber: number): RowBody {
    const row = rows.find((item) => item.rowNumber === rowNumber);
    if (row === undefined) throw new Error('Row missing.');
    return row;
  }

  it('shows exact, suspected and in-file suspicions with their evidence', async () => {
    const { rows, summary } = await staged();
    expect(rowOf(rows, 1).duplicate).toEqual({
      decidedAt: null,
      decision: null,
      reason: null,
      evidence: {
        candidate: {
          amount: '82.35',
          counterpartyName: 'Synthetic store',
          currencyCode: 'BRL',
          description: 'SYNTHETIC market',
          entryKind: 'expense',
          id: entryId,
          kind: 'transaction',
          occurredOn: '2026-11-30',
          rowNumber: null,
        },
        matchedFields: [
          'occurredOn',
          'kind',
          'amount',
          'currency',
          'description',
        ],
        ruleVersion: 1,
      },
      status: 'suspected',
    });
    expect(rowOf(rows, 2).duplicate).toBeNull();
    expect(rowOf(rows, 3).duplicate).toMatchObject({
      evidence: { candidate: { id: null, kind: 'staged_row', rowNumber: 2 } },
      status: 'suspected',
    });
    // Another owner's identical entry never shows up.
    expect(rowOf(rows, 4).duplicate).toBeNull();
    expect(JSON.stringify(rows)).not.toContain(foreignId);
    expect(summary).toMatchObject({
      duplicates: { exact: 0, keptExisting: 0, suspected: 2, undecided: 2 },
    });
  });

  it('refuses the confirmation while a suspicion is undecided', async () => {
    const { batch } = await staged();
    const refused = await confirm(batch.id, batch.version);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES' },
    });
    expect(batches.confirmations).toHaveLength(0);
  });

  it('records revisable decisions, validates them and confirms with the skipped count', async () => {
    const { batch, rows } = await staged();
    const first = rowOf(rows, 1);
    const third = rowOf(rows, 3);

    const kept = await decide(batch.id, first.id, {
      decision: 'keep_existing',
      reason: 'Already recorded by hand',
      version: batch.version,
    });
    expect(kept.statusCode).toBe(200);
    const keptBody = kept.json<Review>();
    expect(keptBody).toMatchObject({
      batch: { version: batch.version + 1 },
      row: {
        duplicate: {
          decision: 'keep_existing',
          reason: 'Already recorded by hand',
        },
        rowNumber: 1,
      },
      summary: {
        duplicates: { keptExisting: 1, undecided: 1 },
        effects: [{ expense: '24.00', income: '1500.00' }],
      },
    });

    const stale = await decide(batch.id, third.id, {
      decision: 'keep_both',
      version: batch.version,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_VERSION_CONFLICT' },
    });
    for (const payload of [
      { decision: 'replace', version: batch.version + 1 },
      { decision: 'keep_both' },
      { decision: 'keep_both', extra: 1, version: batch.version + 1 },
      {
        decision: 'keep_both',
        reason: 'x'.repeat(201),
        version: batch.version + 1,
      },
    ]) {
      expect((await decide(batch.id, third.id, payload)).statusCode).toBe(400);
    }
    const notDuplicate = await decide(batch.id, rowOf(rows, 2).id, {
      decision: 'keep_both',
      version: batch.version + 1,
    });
    expect(notDuplicate.statusCode).toBe(422);
    expect(notDuplicate.json()).toMatchObject({
      error: { code: 'IMPORT_ROW_NOT_DUPLICATE' },
    });

    const both = await decide(batch.id, third.id, {
      decision: 'keep_both',
      version: batch.version + 1,
    });
    expect(both.statusCode).toBe(200);
    const reviewed = both.json<Review>().batch.version;

    const confirmed = await confirm(batch.id, reviewed);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      batch: { status: 'confirmed' },
      importedCount: 3,
      skippedCount: 1,
    });
    const [write] = batches.confirmations;
    expect(
      write?.transactions.map(
        ({ transaction }) => transaction.toSnapshot().description,
      ),
    ).toEqual(['Padaria  SINTÉTICA', 'padaria sintetica', 'Synthetic salary']);
    // The staging row kept as existing stays in the batch.
    const after = await app.inject({
      headers: auth(),
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    expect(
      rowOf(after.json<{ rows: { items: RowBody[] } }>().rows.items, 1)
        .duplicate,
    ).toMatchObject({ decision: 'keep_existing' });
  });

  it('refuses with 409 when a compared entry changed and asks for a new decision', async () => {
    const { batch, rows } = await staged();
    const first = await decide(batch.id, rowOf(rows, 1).id, {
      decision: 'import_new',
      version: batch.version,
    });
    const third = await decide(batch.id, rowOf(rows, 3).id, {
      decision: 'keep_both',
      version: first.json<Review>().batch.version,
    });
    const reviewed = third.json<Review>().batch.version;
    batches.entries.set(`${ownerA}:${accountA}`, [
      recorded({ updatedAt: '2026-12-08T10:00:00.000Z', version: 2 }),
    ]);

    const refused = await confirm(batch.id, reviewed);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_DUPLICATES_CHANGED' },
    });
    expect(batches.confirmations).toHaveLength(0);
    const details = await app.inject({
      headers: auth(),
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    const json = details.json<{
      batch: BatchBody;
      rows: { items: RowBody[] };
    }>();
    expect(json.batch).toMatchObject({
      status: 'preview',
      version: reviewed + 1,
    });
    expect(rowOf(json.rows.items, 1).duplicate?.decision).toBeNull();
    expect(rowOf(json.rows.items, 3).duplicate?.decision).toBe('keep_both');
  });

  it('hides other owners batches and rows with 404', async () => {
    const { batch, rows } = await staged();
    const response = await decide(
      batch.id,
      rowOf(rows, 1).id,
      { decision: 'keep_both', version: batch.version },
      'token-b',
    );
    expect(response.statusCode).toBe(404);
  });

  it('never drops both copies: excluding the earlier copy releases the later one', async () => {
    const { batch, rows } = await staged();
    const kept = await decide(batch.id, rowOf(rows, 3).id, {
      decision: 'keep_existing',
      version: batch.version,
    });
    expect(kept.statusCode).toBe(200);
    const excluded = await app.inject({
      headers: auth(),
      method: 'POST',
      payload: { version: kept.json<Review>().batch.version },
      url: `/api/v1/imports/${batch.id}/rows/${rowOf(rows, 2).id}/exclude`,
    });
    expect(excluded.statusCode).toBe(200);
    expect(excluded.json<Review>().summary).toMatchObject({
      duplicates: { keptExisting: 0, suspected: 1, undecided: 1 },
    });
    const details = await app.inject({
      headers: auth(),
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    expect(
      rowOf(details.json<{ rows: { items: RowBody[] } }>().rows.items, 3)
        .duplicate,
    ).toBeNull();
    const first = await decide(batch.id, rowOf(rows, 1).id, {
      decision: 'keep_both',
      version: excluded.json<Review>().batch.version,
    });
    const confirmed = await confirm(
      batch.id,
      first.json<Review>().batch.version,
    );
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      importedCount: 3,
      skippedCount: 0,
    });
    const [write] = batches.confirmations;
    expect(
      write?.transactions.map(
        ({ transaction }) => transaction.toSnapshot().description,
      ),
    ).toEqual(['Synthetic market', 'padaria sintetica', 'Synthetic salary']);
  });
});

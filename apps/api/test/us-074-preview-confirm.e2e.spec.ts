import {
  GetOwnedAccountUseCase,
  IdempotencyConflictError,
  ResolveAuthenticatedActorUseCase,
  type IdempotencyRequest,
  type ImportBatchRepository,
  type StagedRowRecord,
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
import { configureApplication } from '../src/platform/configure-application.js';
import { LazyUserProfileRepository } from '../src/users/lazy-user-profile-repository.js';
import { InMemoryImportReview } from './support/in-memory-import-review.js';

const ownerA = '11111111-1111-4111-8111-111111111111';
const ownerB = '22222222-2222-4222-8222-222222222222';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const uploadKey = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const confirmKey = '5a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const otherKey = '6b8d2f3e-4c5a-4b7f-9e0d-1f2a3b4c5d6e';
const csv =
  'data;descricao;valor\n30/11/2026;Synthetic salary;1.500,00\n31/02/2026;Synthetic market;-82,35\n02/12/2026;Synthetic refund;10,00\n';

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
  errors: readonly Readonly<{ field: string; code: string }>[];
}>;

describe('US-074 editable preview and confirmation (HTTP)', () => {
  let app: NestFastifyApplication;
  let batches: InMemoryImportBatches;
  const actor = {
    execute: vi.fn<ResolveAuthenticatedActorUseCase['execute']>(),
  };
  const accounts = { execute: vi.fn<GetOwnedAccountUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    batches = new InMemoryImportBatches();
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

  async function staged(): Promise<
    Readonly<{ batch: BatchBody; rows: readonly RowBody[] }>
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
    return {
      batch: details.json<{ batch: BatchBody }>().batch,
      rows: details.json<{ rows: { items: RowBody[] } }>().rows.items,
    };
  }

  function editRow(
    batchId: string,
    rowId: string,
    body: Record<string, unknown>,
    token = 'token-a',
  ): ReturnType<NestFastifyApplication['inject']> {
    return app.inject({
      headers: auth(token),
      method: 'PUT',
      payload: body,
      url: `/api/v1/imports/${batchId}/rows/${rowId}`,
    });
  }

  function confirm(
    batchId: string,
    version: number,
    options: Readonly<{ key?: string | null; token?: string }> = {},
  ): ReturnType<NestFastifyApplication['inject']> {
    const key = options.key === undefined ? confirmKey : options.key;
    return app.inject({
      headers: {
        ...auth(options.token),
        ...(key === null ? {} : { 'idempotency-key': key }),
      },
      method: 'POST',
      payload: { version },
      url: `/api/v1/imports/${batchId}/confirm`,
    });
  }

  const fixedRow = {
    amount: '82.35',
    counterpartyName: 'Synthetic store',
    description: 'Synthetic market',
    kind: 'expense',
    occurredOn: '2026-02-28',
  };

  it('shows the summary with the predicted effect before confirmation', async () => {
    const { batch } = await staged();
    const details = await app.inject({
      headers: auth(),
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    expect(details.json()).toMatchObject({
      batch: { confirmedAt: null, status: 'preview' },
      rows: {
        items: [
          { edited: false, excluded: false, rowNumber: 1 },
          {
            errors: [
              { action: 'fix_format', code: 'invalid_date', field: 'date' },
            ],
            rowNumber: 2,
          },
          { rowNumber: 3 },
        ],
      },
      summary: {
        effects: [
          {
            accountId: accountA,
            currencyCode: 'BRL',
            currencyMinorUnitScale: 2,
            expense: '0.00',
            income: '1510.00',
            net: '1510.00',
          },
        ],
        excluded: 0,
        invalid: 1,
        rows: 3,
        valid: 2,
      },
    });
  });

  it('edits a row to fix a bad date and refuses a stale version', async () => {
    const { batch, rows } = await staged();
    const row = rows[1];
    if (row === undefined) throw new Error('Row 2 missing.');
    const edited = await editRow(batch.id, row.id, {
      ...fixedRow,
      version: batch.version,
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      batch: { status: 'preview', version: batch.version + 1 },
      row: {
        amount: '82.35',
        counterpartyName: 'Synthetic store',
        edited: true,
        errors: [],
        kind: 'expense',
        occurredOn: '2026-02-28',
        rowNumber: 2,
      },
      summary: {
        effects: [{ expense: '82.35', income: '1510.00', net: '1427.65' }],
        invalid: 0,
        valid: 3,
      },
    });

    const stale = await editRow(batch.id, row.id, {
      ...fixedRow,
      version: batch.version,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_VERSION_CONFLICT' },
    });

    const invalid = await editRow(batch.id, row.id, {
      ...fixedRow,
      occurredOn: '2026-02-31',
      version: batch.version + 1,
    });
    expect(invalid.json()).toMatchObject({
      row: { errors: [{ code: 'invalid_date', field: 'date' }] },
      summary: { invalid: 1 },
    });

    for (const payload of [
      { ...fixedRow, amount: 82.35, version: batch.version + 2 },
      { ...fixedRow, version: batch.version + 2, extra: true },
      { ...fixedRow },
    ]) {
      expect((await editRow(batch.id, row.id, payload)).statusCode).toBe(400);
    }
  });

  it('blocks confirmation while an included row is invalid', async () => {
    const { batch } = await staged();
    const refused = await confirm(batch.id, batch.version);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_HAS_INVALID_ROWS' },
    });
    expect(batches.confirmations).toHaveLength(0);
    expect(
      (await confirm(batch.id, batch.version, { key: null })).statusCode,
    ).toBe(400);
  });

  it('confirms exactly the approved rows with the batch link and replays a retry', async () => {
    const { batch, rows } = await staged();
    const [first, second, third] = rows;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('Rows missing.');
    }
    const fixed = await editRow(batch.id, second.id, {
      ...fixedRow,
      version: batch.version,
    });
    const excluded = await app.inject({
      headers: auth(),
      method: 'POST',
      payload: { version: fixed.json<{ batch: BatchBody }>().batch.version },
      url: `/api/v1/imports/${batch.id}/rows/${third.id}/exclude`,
    });
    expect(excluded.statusCode).toBe(200);
    expect(excluded.json()).toMatchObject({
      row: { excluded: true, rowNumber: 3 },
      summary: { excluded: 1, invalid: 0, valid: 2 },
    });
    const reviewed = excluded.json<{ batch: BatchBody }>().batch.version;

    const confirmed = await confirm(batch.id, reviewed);
    expect(confirmed.statusCode).toBe(200);
    const body = confirmed.json<{
      batch: BatchBody & { confirmedAt: string };
      importedCount: number;
    }>();
    expect(body).toMatchObject({
      batch: { id: batch.id, status: 'confirmed', version: reviewed + 1 },
      importedCount: 2,
    });
    expect(body.batch.confirmedAt).toEqual(expect.any(String));
    expect(batches.confirmations).toHaveLength(1);
    const [write] = batches.confirmations;
    expect(write?.batch.id).toBe(batch.id);
    expect(
      write?.transactions.map(({ externalId, transaction }) => ({
        accountId: transaction.toSnapshot().accountId,
        amount: transaction.amount.toDecimal(),
        description: transaction.toSnapshot().description,
        externalId,
        kind: transaction.toSnapshot().kind,
      })),
    ).toEqual([
      {
        accountId: accountA,
        amount: '1500.00',
        description: 'Synthetic salary',
        externalId: null,
        kind: 'income',
      },
      {
        accountId: accountA,
        amount: '82.35',
        description: 'Synthetic market',
        externalId: null,
        kind: 'expense',
      },
    ]);

    const retry = await confirm(batch.id, reviewed);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(body);
    expect(batches.confirmations).toHaveLength(1);

    const again = await confirm(batch.id, reviewed + 1, { key: otherKey });
    expect(again.statusCode).toBe(422);
    expect(again.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_NOT_STAGED' },
    });
    const reused = await confirm(batch.id, reviewed + 1);
    expect(reused.statusCode).toBe(409);
    const afterConfirm = await editRow(batch.id, second.id, {
      ...fixedRow,
      version: reviewed + 1,
    });
    expect(afterConfirm.statusCode).toBe(422);
    expect(batches.confirmations).toHaveLength(1);
  });

  it('hides batches and rows of other owners with 404', async () => {
    const { batch, rows } = await staged();
    const row = rows[0];
    if (row === undefined) throw new Error('Row missing.');
    const responses = await Promise.all([
      app.inject({
        headers: auth('token-b'),
        method: 'GET',
        url: `/api/v1/imports/${batch.id}`,
      }),
      editRow(
        batch.id,
        row.id,
        { ...fixedRow, version: batch.version },
        'token-b',
      ),
      app.inject({
        headers: auth('token-b'),
        method: 'POST',
        payload: { version: batch.version },
        url: `/api/v1/imports/${batch.id}/rows/${row.id}/exclude`,
      }),
      confirm(batch.id, batch.version, { key: otherKey, token: 'token-b' }),
    ]);
    expect(responses.map((response) => response.statusCode)).toEqual([
      404, 404, 404, 404,
    ]);
    const unknownRow = await editRow(
      batch.id,
      '9c2c7a54-73fe-49a3-b0ea-19034bf22baf',
      { ...fixedRow, version: batch.version },
    );
    expect(unknownRow.statusCode).toBe(404);
    expect(batches.confirmations).toHaveLength(0);
  });
});

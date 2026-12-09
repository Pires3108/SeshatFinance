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

const ownerA = '11111111-1111-4111-8111-111111111111';
const ownerB = '22222222-2222-4222-8222-222222222222';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const keyOne = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const keyTwo = '5a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const validCsv =
  'data;descricao;valor\n30/11/2026;Synthetic salary;1.500,00\n01/12/2026;Synthetic market;-82,35\n02/12/2026;Synthetic broken;abc\n';
const png = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

type Part = Readonly<{
  name: string;
  value?: string;
  filename?: string;
  content?: Buffer;
}>;

function multipart(parts: readonly Part[]): {
  payload: Buffer;
  headers: Record<string, string>;
} {
  const boundary = '----seshat-synthetic-boundary';
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.filename === undefined
        ? `form-data; name="${part.name}"`
        : `form-data; name="${part.name}"; filename="${part.filename}"`;
    const type =
      part.filename === undefined
        ? ''
        : 'Content-Type: application/octet-stream\r\n';
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: ${disposition}\r\n${type}\r\n`,
      ),
      part.content ?? Buffer.from(part.value ?? ''),
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat(chunks),
  };
}

class InMemoryImportBatches implements ImportBatchRepository {
  public readonly batches = new Map<string, ImportBatch>();
  public readonly rows = new Map<string, readonly StagedRowRecord[]>();
  public stageCalls = 0;
  private readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    const stored = this.responses.get(`${request.ownerId}:${request.key}`);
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
    this.responses.set(`${request.ownerId}:${request.key}`, {
      payload: JSON.stringify(request.payload),
      response,
    });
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

  public listForOwner(
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<
    Readonly<{ batches: readonly ImportBatch[]; totalCount: number }>
  > {
    const owned = [...this.batches.values()].filter(
      (batch) => batch.ownerId === ownerId,
    );
    return Promise.resolve({
      batches: owned.slice(page.offset, page.offset + page.limit),
      totalCount: owned.length,
    });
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

  public saveDiscarded(
    batch: ImportBatch,
    expectedVersion: number,
  ): Promise<boolean> {
    if (this.batches.get(batch.id)?.version !== expectedVersion) {
      return Promise.resolve(false);
    }
    this.batches.set(batch.id, ImportBatch.restore(batch.toSnapshot()));
    this.rows.delete(batch.id);
    return Promise.resolve(true);
  }

  public findStale(): Promise<readonly ImportBatch[]> {
    return Promise.resolve([]);
  }
}

describe('US-071 import upload, batch and staging (HTTP)', () => {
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

  function upload(
    file: Readonly<{ filename: string; content: Buffer }>,
    options: Readonly<{
      key?: string | null;
      token?: string;
      accountId?: string;
      extra?: readonly Part[];
    }> = {},
  ): ReturnType<NestFastifyApplication['inject']> {
    const body = multipart([
      { name: 'accountId', value: options.accountId ?? accountA },
      { content: file.content, filename: file.filename, name: 'file' },
      ...(options.extra ?? []),
    ]);
    const key = options.key === undefined ? keyOne : options.key;
    return app.inject({
      headers: {
        ...body.headers,
        authorization: `Bearer ${options.token ?? 'token-a'}`,
        ...(key === null ? {} : { 'idempotency-key': key }),
      },
      method: 'POST',
      payload: body.payload,
      url: '/api/v1/imports',
    });
  }

  const csv = (
    content: string = validCsv,
  ): Readonly<{
    filename: string;
    content: Buffer;
  }> => ({ content: Buffer.from(content), filename: 'C:\\fake\\extrato.csv' });

  it('stages a valid CSV as a preview batch with normalized rows', async () => {
    const response = await upload(csv());
    expect(response.statusCode).toBe(201);
    const batch = response.json<Record<string, unknown>>();
    expect(batch).toMatchObject({
      accountId: accountA,
      currencyCode: 'BRL',
      failureCode: null,
      fileName: 'extrato.csv',
      format: 'csv',
      status: 'preview',
      totals: { invalid: 1, rows: 3, valid: 2 },
    });
    expect(batch).not.toHaveProperty('contentSha256');

    const details = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${String(batch.id)}?limit=2`,
    });
    expect(details.statusCode).toBe(200);
    expect(details.json()).toMatchObject({
      batch: { id: batch.id, status: 'preview' },
      rows: {
        items: [
          {
            amount: '1500.00',
            description: 'Synthetic salary',
            errors: [],
            kind: 'income',
            occurredOn: '2026-11-30',
            rowNumber: 1,
          },
          {
            amount: '82.35',
            kind: 'expense',
            occurredOn: '2026-12-01',
            rowNumber: 2,
          },
        ],
        limit: 2,
        offset: 0,
        totalCount: 3,
      },
    });
    const third = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${String(batch.id)}?offset=2`,
    });
    expect(third.json()).toMatchObject({
      rows: {
        items: [
          {
            amount: null,
            errors: [
              { action: 'fix_format', code: 'invalid_amount', field: 'amount' },
            ],
          },
        ],
      },
    });

    const list = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: '/api/v1/imports',
    });
    expect(list.json()).toMatchObject({
      items: [{ id: batch.id }],
      totalCount: 1,
    });
  });

  it('returns the same batch for a retried key without duplicating staging', async () => {
    const first = await upload(csv());
    const retry = await upload(csv());
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect(batches.stageCalls).toBe(1);
    expect(batches.batches.size).toBe(1);

    const conflict = await upload(csv(`${validCsv}03/12/2026;Other;1,00\n`));
    expect(conflict.statusCode).toBe(409);
    expect(batches.batches.size).toBe(1);
  });

  it.each([
    ['a PNG renamed to .csv', { content: png, filename: 'extrato.csv' }],
    [
      'binary content',
      {
        content: Buffer.from([0x64, 0x61, 0x74, 0x61, 0x00, 0x01, 0x02]),
        filename: 'extrato.csv',
      },
    ],
    [
      'an unsupported extension',
      { content: Buffer.from(validCsv), filename: 'extrato.exe' },
    ],
  ])('rejects %s safely without recording a batch', async (_, file) => {
    const response = await upload(file);
    expect(response.statusCode).toBe(415);
    expect(response.json()).toMatchObject({
      error: { code: 'IMPORT_UNSUPPORTED_FILE' },
    });
    expect(response.body).not.toContain('Synthetic');
    expect(batches.batches.size).toBe(0);
  });

  it('rejects a format hint that differs from the extension', async () => {
    const response = await upload(csv(), {
      extra: [{ name: 'format', value: 'ofx' }],
    });
    expect(response.statusCode).toBe(415);
    expect(batches.batches.size).toBe(0);
  });

  it('rejects a file over 5 MB with a safe 413', async () => {
    const response = await upload({
      content: Buffer.alloc(5 * 1024 * 1024 + 1, 0x61),
      filename: 'extrato.csv',
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({
      error: {
        code: 'IMPORT_FILE_TOO_LARGE',
        message: 'O arquivo excede o limite de 5 MB.',
      },
    });
    expect(batches.batches.size).toBe(0);
  });

  it('rejects more than 10 000 rows', async () => {
    const response = await upload(
      csv(`data,descricao,valor\n${'2026-11-30,Synthetic,1\n'.repeat(10_001)}`),
    );
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      error: { code: 'IMPORT_TOO_MANY_ROWS' },
    });
    expect(batches.batches.size).toBe(0);
  });

  it('records a failed batch when the layout is not recognized', async () => {
    const response = await upload(csv('a,b,c\n1,2,3\n'));
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      failureCode: 'unknown_columns',
      status: 'failed',
      totals: { rows: 0 },
    });
  });

  it('hides batches and accounts of another owner', async () => {
    const created = (await upload(csv())).json<{ id: string }>();
    const read = await app.inject({
      headers: { authorization: 'Bearer token-b' },
      method: 'GET',
      url: `/api/v1/imports/${created.id}`,
    });
    expect(read.statusCode).toBe(404);
    expect(read.body).not.toContain('Synthetic');
    const discard = await app.inject({
      headers: { authorization: 'Bearer token-b' },
      method: 'POST',
      url: `/api/v1/imports/${created.id}/discard`,
    });
    expect(discard.statusCode).toBe(404);
    const list = await app.inject({
      headers: { authorization: 'Bearer token-b' },
      method: 'GET',
      url: '/api/v1/imports',
    });
    expect(list.json()).toMatchObject({ items: [], totalCount: 0 });
    const foreignAccount = await upload(csv(), {
      key: keyTwo,
      token: 'token-b',
    });
    expect(foreignAccount.statusCode).toBe(404);
    expect(batches.batches.size).toBe(1);
  });

  it('discards an owned batch and drops its staged rows', async () => {
    const created = (await upload(csv())).json<{ id: string }>();
    const discard = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'POST',
      url: `/api/v1/imports/${created.id}/discard`,
    });
    expect(discard.statusCode).toBe(200);
    expect(discard.json()).toMatchObject({ status: 'discarded' });
    const details = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${created.id}`,
    });
    expect(details.json()).toMatchObject({
      batch: { status: 'discarded', totals: { rows: 3 } },
      rows: { items: [], totalCount: 0 },
    });
    const again = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'POST',
      url: `/api/v1/imports/${created.id}/discard`,
    });
    expect(again.statusCode).toBe(422);
  });

  it('validates the request envelope before staging', async () => {
    expect((await upload(csv(), { key: null })).statusCode).toBe(400);
    expect((await upload(csv(), { accountId: 'not-a-uuid' })).statusCode).toBe(
      400,
    );
    const twoFiles = await upload(csv(), {
      extra: [
        { content: Buffer.from(validCsv), filename: 'b.csv', name: 'file' },
      ],
    });
    expect(twoFiles.statusCode).toBe(400);
    const json = await app.inject({
      headers: {
        authorization: 'Bearer token-a',
        'idempotency-key': keyOne,
      },
      method: 'POST',
      payload: { accountId: accountA },
      url: '/api/v1/imports',
    });
    expect(json.statusCode).toBe(415);
    const anonymous = await app.inject({
      method: 'GET',
      url: '/api/v1/imports',
    });
    expect(anonymous.statusCode).toBe(401);
    expect(batches.batches.size).toBe(0);
  });
});

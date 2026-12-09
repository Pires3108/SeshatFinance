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
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const keyOne = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const keyTwo = '5a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';
const keyThree = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const ofx = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  'ENCODING:USASCII',
  'CHARSET:1252',
  '',
  '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKTRANLIST>',
  '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261105000000[-3:BRT]<TRNAMT>1500.00<FITID>SYN-E2E-1<NAME>Synthetic Employer<MEMO>Synthetic salary</STMTTRN>',
  '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261130233000[-3:BRT]<TRNAMT>-82.35<FITID>SYN-E2E-2<MEMO>Synthetic market</STMTTRN>',
  '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
].join('\r\n');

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

describe('US-072 OFX, CSV and JSON statements (HTTP)', () => {
  let app: NestFastifyApplication;
  let batches: InMemoryImportBatches;
  const actor = {
    execute: vi.fn<ResolveAuthenticatedActorUseCase['execute']>(),
  };
  const accounts = { execute: vi.fn<GetOwnedAccountUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    batches = new InMemoryImportBatches();
    actor.execute.mockReset();
    actor.execute.mockImplementation(() =>
      Promise.resolve({ id: ownerA } as never),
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
    filename: string,
    content: string,
    key: string = keyOne,
  ): ReturnType<NestFastifyApplication['inject']> {
    const body = multipart([
      { name: 'accountId', value: accountA },
      { content: Buffer.from(content), filename, name: 'file' },
    ]);
    return app.inject({
      headers: {
        ...body.headers,
        authorization: 'Bearer token-a',
        'idempotency-key': key,
      },
      method: 'POST',
      payload: body.payload,
      url: '/api/v1/imports',
    });
  }

  async function rowsOf(batchId: string): Promise<unknown> {
    const details = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${batchId}`,
    });
    expect(details.statusCode).toBe(200);
    return details.json<{ rows: unknown }>().rows;
  }

  it('stages two OFX transactions linked to the batch', async () => {
    const response = await upload('extrato.ofx', ofx);
    expect(response.statusCode).toBe(201);
    const batch = response.json<{ id: string }>();
    expect(batch).toMatchObject({
      failureCode: null,
      format: 'ofx',
      status: 'preview',
      totals: { invalid: 0, rows: 2, valid: 2 },
    });
    expect(batches.rows.get(batch.id)).toHaveLength(2);
    expect(await rowsOf(batch.id)).toMatchObject({
      items: [
        {
          amount: '1500.00',
          counterpartyName: 'Synthetic Employer',
          description: 'Synthetic salary',
          errors: [],
          externalId: 'SYN-E2E-1',
          kind: 'income',
          occurredOn: '2026-11-05',
          rowNumber: 1,
        },
        {
          amount: '82.35',
          description: 'Synthetic market',
          errors: [],
          externalId: 'SYN-E2E-2',
          kind: 'expense',
          occurredOn: '2026-11-30',
          rowNumber: 2,
        },
      ],
      totalCount: 2,
    });
  });

  it('flags every OFX row in another currency without rejecting the file', async () => {
    const response = await upload(
      'extrato.ofx',
      ofx.replace('<CURDEF>BRL', '<CURDEF>USD'),
    );
    expect(response.json()).toMatchObject({
      status: 'preview',
      totals: { invalid: 2, rows: 2, valid: 0 },
    });
    const id = response.json<{ id: string }>().id;
    const currencyError = {
      action: 'choose_matching_account',
      code: 'currency_mismatch',
      field: 'currency',
    };
    expect(await rowsOf(id)).toMatchObject({
      items: [{ errors: [currencyError] }, { errors: [currencyError] }],
    });
  });

  it('records an OFX with a DOCTYPE as a failed batch with no rows', async () => {
    const response = await upload(
      'extrato.ofx',
      `<?xml version="1.0"?><!DOCTYPE OFX [<!ENTITY x SYSTEM "file:///etc/hosts">]>\n<?OFX OFXHEADER="200"?><OFX>&x;</OFX>`,
    );
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      failureCode: 'unsafe_content',
      status: 'failed',
      totals: { rows: 0 },
    });
    expect(response.body).not.toContain('etc/hosts');
  });

  it('reports a CSV row with an invalid amount, naming the field', async () => {
    const response = await upload(
      'extrato.csv',
      'Date,Description,Amount\n2026-11-01,Synthetic coffee,-4.50\n2026-11-02,Synthetic broken,ten\n',
    );
    expect(response.json()).toMatchObject({
      format: 'csv',
      totals: { invalid: 1, rows: 2, valid: 1 },
    });
    const id = response.json<{ id: string }>().id;
    expect(await rowsOf(id)).toMatchObject({
      items: [
        { amount: '4.50', errors: [], kind: 'expense' },
        {
          amount: null,
          errors: [
            { action: 'fix_format', code: 'invalid_amount', field: 'amount' },
          ],
          rowNumber: 2,
        },
      ],
    });
    expect(JSON.stringify(await rowsOf(id))).not.toContain('ten');
  });

  it('stages a JSON document and keeps a number amount as a row error', async () => {
    const response = await upload(
      'extrato.json',
      JSON.stringify({
        currency: 'BRL',
        format: 'seshat-import',
        transactions: [
          {
            amount: '1234.56',
            date: '2026-11-30',
            description: 'Synthetic rent',
            kind: 'expense',
          },
          {
            amount: 0.1,
            date: '2026-11-30',
            description: 'Synthetic float',
            kind: 'income',
          },
        ],
        version: 1,
      }),
    );
    expect(response.json()).toMatchObject({
      format: 'json',
      status: 'preview',
      totals: { invalid: 1, rows: 2, valid: 1 },
    });
    const id = response.json<{ id: string }>().id;
    expect(await rowsOf(id)).toMatchObject({
      items: [
        { amount: '1234.56', kind: 'expense' },
        {
          amount: null,
          errors: [
            {
              action: 'quote_amount',
              code: 'amount_must_be_string',
              field: 'amount',
            },
          ],
        },
      ],
    });

    const unknownVersion = await upload(
      'extrato.json',
      JSON.stringify({
        currency: 'BRL',
        format: 'seshat-import',
        transactions: [],
        version: 99,
      }),
      keyTwo,
    );
    expect(unknownVersion.json()).toMatchObject({
      failureCode: 'unsupported_version',
      status: 'failed',
    });
  });

  it('stages the same rows for the same bytes under different keys', async () => {
    const first = (await upload('extrato.ofx', ofx)).json<{ id: string }>();
    const second = (await upload('extrato.ofx', ofx, keyThree)).json<{
      id: string;
    }>();
    expect(second.id).not.toBe(first.id);
    const strip = (rows: unknown): unknown =>
      (rows as { items: Record<string, unknown>[] }).items.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'id')),
      );
    expect(strip(await rowsOf(second.id))).toEqual(
      strip(await rowsOf(first.id)),
    );
  });
});

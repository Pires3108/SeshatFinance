import {
  GetOwnedAccountUseCase,
  IdempotencyConflictError,
  ResolveAuthenticatedActorUseCase,
  StatementReaderBusyError,
  type IdempotencyRequest,
  type ImportBatchRepository,
  type StagedRowRecord,
} from '@seshat/application';
import { Currency, ImportBatch } from '@seshat/domain';
import { PdfStatementParser } from '@seshat/importers';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { LazyImportBatchRepository } from '../src/imports/lazy-import-batch-repository.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { InMemoryImportReview } from './support/in-memory-import-review.js';
import { textPdf } from './support/text-pdf.js';

/** Each file starts a thread and loads the library, slow on a cold disk. */
vi.setConfig({ testTimeout: 60_000 });

const ownerA = '11111111-1111-4111-8111-111111111111';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const keyOne = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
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

class InMemoryImportBatches
  extends InMemoryImportReview
  implements ImportBatchRepository
{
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

describe('US-077 digital PDF statements (HTTP)', () => {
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
    content: Uint8Array,
    path = '/api/v1/imports',
  ): ReturnType<NestFastifyApplication['inject']> {
    const body = multipart([
      ...(path.endsWith('/inspect')
        ? []
        : [{ name: 'accountId', value: accountA }]),
      { content: Buffer.from(content), filename, name: 'file' },
    ]);
    return app.inject({
      headers: {
        ...body.headers,
        authorization: 'Bearer token-a',
        'idempotency-key': keyOne,
      },
      method: 'POST',
      payload: body.payload,
      url: path,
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

  const statement = textPdf([
    [
      ['Data', 40, 100],
      ['Historico', 120, 100],
      ['Valor (R$)', 460, 100],
      ['05/12/2026', 40, 120],
      ['Synthetic market', 120, 120],
      ['-82,35', 465, 120],
      ['06/12/2026', 40, 134],
      ['Synthetic unclear', 120, 134],
      ['10,00', 465, 134],
      ['07/12/2026', 40, 148],
      ['Synthetic salary', 120, 148],
      ['+1.500,00', 465, 148],
    ],
    [
      ['Synthetic information', 40, 100],
      ['Total da Synthetic house', 120, 120],
      ['-99,00', 465, 120],
    ],
  ]);

  it('RF-074 ADR-052: stages the rows for review and names the pages to check', async () => {
    const inspected = await upload(
      'extrato.pdf',
      statement,
      '/api/v1/imports/inspect',
    );
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json()).toMatchObject({
      failureCode: null,
      format: 'pdf',
      mappingApplicable: false,
    });
    const response = await upload('extrato.pdf', statement);
    expect(response.statusCode).toBe(201);
    const batch = response.json<{ id: string }>();
    expect(batch).toMatchObject({
      document: {
        notices: [
          { page: 2, reason: 'no_rows' },
          { lines: [2], page: 2, reason: 'summary_lines' },
        ],
        pageCount: 2,
      },
      format: 'pdf',
      status: 'preview',
      totals: { invalid: 1, rows: 3, valid: 2 },
    });
    expect(await rowsOf(batch.id)).toMatchObject({
      items: [
        {
          amount: '82.35',
          errors: [],
          extraction: { confidence: 'high', page: 1, x: 40, y: 120 },
          kind: 'expense',
          occurredOn: '2026-12-05',
        },
        {
          amount: '10.00',
          errors: [
            { action: 'provide_value', code: 'ambiguous_sign', field: 'kind' },
          ],
          extraction: { confidence: 'low' },
          kind: null,
        },
        { amount: '1500.00', kind: 'income' },
      ],
    });
  });

  it('RN-044: neither the response nor the staging holds the file', async () => {
    const response = await upload('extrato.pdf', statement);
    const { id } = response.json<{ id: string }>();
    const stored = JSON.stringify([
      batches.batches.get(id)?.toSnapshot(),
      batches.rows.get(id),
      response.json(),
    ]);
    expect(stored).not.toMatch(/%PDF|endstream|Synthetic information/u);
  });

  it('RNF-030: refuses a file that is not a PDF without recording it', async () => {
    const response = await upload('extrato.pdf', Buffer.from('data;valor\n'));
    expect(response.statusCode).toBe(415);
    expect(batches.stageCalls).toBe(0);
  });

  it.each([
    ['no_extractable_text', textPdf([[]])],
    ['unrecognized_layout', textPdf([[['Synthetic contract', 40, 100]]])],
    ['unreadable_content', statement.subarray(0, statement.length - 40)],
  ])('records %s as a failed batch with no rows', async (code, bytes) => {
    const response = await upload('extrato.pdf', bytes);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      document: null,
      failureCode: code,
      status: 'failed',
      totals: { rows: 0 },
    });
  });

  it('answers 503 with a public code while too many files are read', async () => {
    const busy = vi
      .spyOn(PdfStatementParser.prototype, 'parse')
      .mockRejectedValueOnce(new StatementReaderBusyError());
    const refused = await upload('extrato.pdf', statement);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_READER_BUSY' },
    });
    busy.mockRestore();
    // Nothing was recorded, so the same key works.
    expect((await upload('extrato.pdf', statement)).statusCode).toBe(201);
  });
});

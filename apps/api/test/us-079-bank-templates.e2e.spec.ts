import { randomUUID } from 'node:crypto';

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
import { InMemoryImportReview } from './support/in-memory-import-review.js';

const ownerA = '11111111-1111-4111-8111-111111111111';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const cardA = '8d3d8b65-84af-4ab4-a1fb-2a145ce33cb0';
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

describe('US-079 bank templates (HTTP)', () => {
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
        [accountA, cardA].includes(accountId) && actorId === ownerA
          ? ({
              initialBalance: { currency: Currency.create('BRL', 2) },
              lifecycle: 'active',
              type: {
                key: accountId === cardA ? 'credit-card' : 'checking-account',
              },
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

  async function upload(
    content: string,
    fields: Readonly<Record<string, string>>,
    path = '/api/v1/imports',
    filename = 'extrato.csv',
  ): ReturnType<NestFastifyApplication['inject']> {
    const body = multipart([
      ...Object.entries(fields).map(([name, value]) => ({ name, value })),
      { content: Buffer.from(content), filename, name: 'file' },
    ]);
    return app.inject({
      headers: {
        ...body.headers,
        authorization: 'Bearer token-a',
        'idempotency-key': randomUUID(),
      },
      method: 'POST',
      payload: body.payload,
      url: path,
    });
  }

  const account = [
    'Extrato Conta Corrente',
    'Conta ;00000000',
    'Período ;01/12/2026 a 31/12/2026',
    'Saldo ;70,00',
    'Data Lançamento;Histórico;Descrição;Valor;Saldo',
    '04/12/2026;Pix recebido;Synthetic origin;100,00;100,00',
    '05/12/2026;Pix enviado;Synthetic market;-30,00;70,00',
  ].join('\n');
  const invoice = [
    'date,title,amount',
    '2026-12-04,Synthetic store,"82,35"',
    '2026-12-05,Pagamento recebido,"- 82,35"',
  ].join('\n');

  it('tells the template found on inspection and in the batch', async () => {
    const inspected = await upload(account, {}, '/api/v1/imports/inspect');
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json()).toMatchObject({
      bankTemplate: { status: 'applied', template: 'inter-account' },
    });
    const response = await upload(account, { accountId: accountA });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      bankTemplate: {
        balanceCheck: { result: 'matched', rows: [] },
        confidence: 'medium',
        evidence: ['column_titles', 'document_title', 'header_fields'],
        status: 'applied',
        template: 'inter-account',
        version: 1,
      },
      status: 'preview',
      totals: { invalid: 0, rows: 2, valid: 2 },
    });
  });

  it('reads the file without the template when the holder refuses it', async () => {
    const refused = await upload(account, {
      accountId: accountA,
      bankTemplate: 'none',
    });
    expect(refused.json()).toMatchObject({
      bankTemplate: { status: 'refused' },
      failureCode: 'unknown_columns',
    });
    const invalid = await upload(account, {
      accountId: accountA,
      bankTemplate: 'inter-account',
    });
    expect(invalid.statusCode).toBe(400);
    expect(batches.stageCalls).toBe(1);
  });

  async function rowsOf(batchId: string): Promise<unknown> {
    const details = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${batchId}`,
    });
    return details.json<{ rows: { items: unknown } }>().rows.items;
  }

  it('RN-083: a mapping sent for a CSV invoice does not give it directions', async () => {
    const response = await upload(invoice, {
      accountId: accountA,
      mapping: JSON.stringify({
        columns: { amount: 2, date: 0, description: 1 },
        dateFormat: 'yyyy-mm-dd',
        decimalConvention: 'pt-BR',
        headerRow: 1,
        version: 1,
      }),
    });
    const batch = response.json<{ id: string }>();
    expect(batch).toMatchObject({
      bankTemplate: { status: 'refused' },
      status: 'preview',
      totals: { valid: 0 },
    });
    expect(await rowsOf(batch.id)).toMatchObject([
      { amount: '82.35', errors: [{ code: 'ambiguous_sign' }], kind: null },
      { kind: null },
    ]);
  });

  it('RN-083: refusing the template does not make an OFX invoice an account', async () => {
    const entry = (amount: string, memo: string): string =>
      `<STMTTRN><DTPOSTED>20261204</DTPOSTED><TRNAMT>${amount}</TRNAMT><FITID>${memo}</FITID><MEMO>${memo}</MEMO></STMTTRN>`;
    const ofx = `OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>NU SINTETICA S.A.</ORG></FI></SONRS></SIGNONMSGSRSV1><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>${entry('-82.35', 'Synthetic store')}${entry('82.35', 'Pagamento recebido')}</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
    const send = (accountId: string): ReturnType<typeof upload> =>
      upload(
        ofx,
        { accountId, bankTemplate: 'none' },
        '/api/v1/imports',
        'fatura.ofx',
      );
    expect((await send(accountA)).json()).toMatchObject({
      bankTemplate: { status: 'refused' },
      failureCode: 'card_account_required',
      totals: { rows: 0 },
    });
    const batch = (await send(cardA)).json<{ id: string }>();
    expect(await rowsOf(batch.id)).toMatchObject([
      { errors: [], kind: 'expense' },
      { errors: [{ code: 'card_payment' }], kind: null },
    ]);
  });

  it('INV-014: takes an invoice only in a card account, its payment blocked', async () => {
    const wrong = await upload(invoice, { accountId: accountA });
    expect(wrong.json()).toMatchObject({
      failureCode: 'card_account_required',
      status: 'failed',
      totals: { rows: 0 },
    });
    const right = await upload(invoice, { accountId: cardA });
    const batch = right.json<{ id: string }>();
    expect(batch).toMatchObject({
      status: 'preview',
      totals: { invalid: 1, rows: 2, valid: 1 },
    });
    const details = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    expect(details.json<{ rows: unknown }>().rows).toMatchObject({
      items: [
        { amount: '82.35', errors: [], kind: 'expense' },
        {
          amount: '82.35',
          errors: [
            { action: 'exclude_row', code: 'card_payment', field: 'kind' },
          ],
          kind: null,
        },
      ],
    });
  });
});

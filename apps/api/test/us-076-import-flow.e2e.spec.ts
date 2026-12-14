import { crc32, deflateRawSync } from 'node:zlib';

import {
  GetOwnedAccountUseCase,
  IdempotencyConflictError,
  ResolveAuthenticatedActorUseCase,
  type IdempotencyRequest,
  type ImportBatchRepository,
  type ImportMappingTemplateRepository,
  type MappingTemplateWrite,
  type StagedRowRecord,
} from '@seshat/application';
import {
  Currency,
  ImportBatch,
  type DuplicateTransactionRecord,
  type ImportMappingTemplate,
} from '@seshat/domain';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { LazyImportBatchRepository } from '../src/imports/lazy-import-batch-repository.js';
import { LazyImportMappingTemplateRepository } from '../src/imports/lazy-import-mapping-template-repository.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { LazyUserProfileRepository } from '../src/users/lazy-user-profile-repository.js';
import { InMemoryImportReview } from './support/in-memory-import-review.js';

const ownerA = '11111111-1111-4111-8111-111111111111';
const ownerB = '22222222-2222-4222-8222-222222222222';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const entryId = '3d2c7a54-73fe-49a3-b0ea-19034bf22bb0';
const csv =
  'id;data;descricao;valor\nFIT-1;30/11/2026;Synthetic market;-82,35\n;31/02/2026;Synthetic pharmacy;-40,00\n;01/12/2026;Synthetic salary;1.500,00\n';
const mapping = {
  columns: { amount: 2, date: 0, description: 1 },
  dateFormat: 'auto',
  decimalConvention: 'auto',
  headerRow: 1,
  version: 1,
};

type Part = Readonly<{
  name: string;
  value?: string;
  filename?: string;
  content?: Buffer;
  contentType?: string;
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
        : `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n`;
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

/** A plain synthetic ZIP with real CRC-32 values. */
function zip(
  entries: readonly Readonly<{ name: string; data: string }>[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data);
    const body = deflateRawSync(raw);
    const name = Buffer.from(entry.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + body.byteLength;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function workbook(
  extra: readonly Readonly<{ name: string; data: string }>[] = [],
): Buffer {
  return zip([
    {
      data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
      name: '[Content_Types].xml',
    },
    {
      data: '<workbook><sheets><sheet name="Extrato" sheetId="1" r:id="rId1"/></sheets></workbook>',
      name: 'xl/workbook.xml',
    },
    {
      data: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      name: 'xl/_rels/workbook.xml.rels',
    },
    {
      data: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Data</t></is></c></row></sheetData></worksheet>',
      name: 'xl/worksheets/sheet1.xml',
    },
    ...extra,
  ]);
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

class InMemoryTemplates implements ImportMappingTemplateRepository {
  public readonly items = new Map<string, ImportMappingTemplate>();

  public insert(
    template: ImportMappingTemplate,
  ): Promise<'saved' | 'duplicate_name'> {
    this.items.set(template.id, template);
    return Promise.resolve('saved');
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportMappingTemplate | null> {
    const item = this.items.get(id);
    return Promise.resolve(item?.ownerId === ownerId ? item : null);
  }

  public listForOwner(
    ownerId: string,
  ): Promise<readonly ImportMappingTemplate[]> {
    return Promise.resolve(
      [...this.items.values()].filter((item) => item.ownerId === ownerId),
    );
  }

  public save(
    template: ImportMappingTemplate,
    expectedVersion: number,
  ): Promise<MappingTemplateWrite> {
    if (this.items.get(template.id)?.version !== expectedVersion) {
      return Promise.resolve('conflict');
    }
    this.items.set(template.id, template);
    return Promise.resolve('saved');
  }

  public deleteForOwner(id: string, ownerId: string): Promise<boolean> {
    if (this.items.get(id)?.ownerId !== ownerId) return Promise.resolve(false);
    return Promise.resolve(this.items.delete(id));
  }
}

type BatchBody = Readonly<{
  id: string;
  status: string;
  version: number;
  fileName: string;
}>;
type RowBody = Readonly<{
  id: string;
  rowNumber: number;
  description: string | null;
  errors: readonly Readonly<{ code: string; field: string }>[];
  duplicate: Readonly<{ status: string; decision: string | null }> | null;
}>;
type Details = Readonly<{
  batch: BatchBody;
  rows: Readonly<{ items: readonly RowBody[] }>;
  summary: Record<string, unknown>;
}>;

function recorded(): DuplicateTransactionRecord {
  return {
    amount: '82.35',
    counterpartyName: null,
    currencyCode: 'BRL',
    description: 'SYNTHETIC market',
    externalId: null,
    id: entryId,
    kind: 'expense',
    occurredOn: '2026-11-30',
    updatedAt: '2026-11-30T15:00:00.000Z',
    version: 1,
  };
}

/**
 * US-076 (SESHAT-92): the import journey over HTTP, hostile files at the
 * upload boundary and horizontal authorization on every import route.
 * Persistence-level proof (balances, atomicity) is in
 * packages/database/src/imports/s12-invariants.integration.spec.ts.
 */
describe('US-076 import flow, malicious files and authorization (HTTP)', () => {
  let app: NestFastifyApplication;
  let batches: InMemoryImportBatches;
  let templates: InMemoryTemplates;
  let keys: number;
  const actor = {
    execute: vi.fn<ResolveAuthenticatedActorUseCase['execute']>(),
  };
  const accounts = { execute: vi.fn<GetOwnedAccountUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    batches = new InMemoryImportBatches();
    templates = new InMemoryTemplates();
    keys = 0;
    batches.entries.set(`${ownerA}:${accountA}`, [recorded()]);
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
      .overrideProvider(LazyImportMappingTemplateRepository)
      .useValue(templates)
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

  function send(
    url: string,
    parts: readonly Part[],
    token = 'token-a',
  ): ReturnType<NestFastifyApplication['inject']> {
    const body = multipart(parts);
    return app.inject({
      headers: {
        ...body.headers,
        ...auth(token),
        'idempotency-key': nextKey(),
      },
      method: 'POST',
      payload: body.payload,
      url,
    });
  }

  const account: Part = { name: 'accountId', value: accountA };
  const file = (
    filename: string,
    content: Buffer | string,
    contentType?: string,
  ): Part => ({
    content: typeof content === 'string' ? Buffer.from(content) : content,
    filename,
    name: 'file',
    ...(contentType === undefined ? {} : { contentType }),
  });

  async function details(batchId: string, token = 'token-a'): Promise<Details> {
    const response = await app.inject({
      headers: auth(token),
      method: 'GET',
      url: `/api/v1/imports/${batchId}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json<Details>();
  }

  async function staged(content: string = csv): Promise<Details> {
    const created = await send('/api/v1/imports', [
      account,
      file('extrato.csv', content),
    ]);
    expect(created.statusCode).toBe(201);
    return details(created.json<BatchBody>().id);
  }

  function rowOf(rows: Details['rows'], rowNumber: number): RowBody {
    const found = rows.items.find((item) => item.rowNumber === rowNumber);
    if (found === undefined) throw new Error('Row missing.');
    return found;
  }

  function post(
    url: string,
    payload: Record<string, unknown>,
    options: Readonly<{ token?: string; key?: string }> = {},
  ): ReturnType<NestFastifyApplication['inject']> {
    return app.inject({
      headers: {
        ...auth(options.token),
        ...(options.key === undefined
          ? {}
          : { 'idempotency-key': options.key }),
      },
      method: 'POST',
      payload,
      url,
    });
  }

  // Fails if any hostile file reaches staging or its bytes are echoed back.
  it('RNF-030 RN-044: refuses executables, archives, macros and type mismatches with 415 and stores nothing', async () => {
    const mz = Buffer.concat([
      Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
      Buffer.from('OFXHEADER:100 synthetic-payload'),
    ]);
    const elf = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      Buffer.from('{"synthetic-payload":1}'),
    ]);
    const cases: readonly Part[] = [
      file('extrato.ofx', mz),
      file('extrato.json', elf),
      // The declared MIME type is never trusted: the real signature decides.
      file('extrato.csv', mz, 'text/csv'),
      file('extrato.xlsx', mz),
      file(
        'extrato.xlsx',
        workbook([{ data: 'synthetic-payload', name: '../../evil.xml' }]),
      ),
      file(
        'extrato.xlsx',
        workbook([{ data: 'synthetic-payload', name: 'xl/vbaProject.bin' }]),
      ),
      file('extrato.xlsm', workbook()),
      file('extrato.csv.exe', Buffer.from(csv)),
    ];
    for (const url of ['/api/v1/imports/inspect', '/api/v1/imports']) {
      for (const part of cases) {
        const response = await send(
          url,
          url === '/api/v1/imports' ? [account, part] : [part],
        );
        expect(response.statusCode).toBe(415);
        expect(response.json()).toMatchObject({
          error: { code: 'IMPORT_UNSUPPORTED_FILE' },
        });
        expect(response.body).not.toContain('synthetic-payload');
      }
    }
    expect(batches.stageCalls).toBe(0);
    expect(batches.batches.size).toBe(0);
  });

  // Fails if a DTD is expanded or invalid text is staged instead of failing
  // the batch without rows.
  it('RNF-030: well-typed hostile content fails the batch with no rows and no echo', async () => {
    const laughs = await send('/api/v1/imports', [
      account,
      file(
        'extrato.ofx',
        'OFXHEADER:100\nDATA:OFXSGML\n\n<!DOCTYPE OFX [<!ENTITY a "synthetic-payload"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><OFX>&b;</OFX>',
      ),
    ]);
    const invalidUtf8 = await send('/api/v1/imports', [
      account,
      file(
        'extrato.json',
        Buffer.concat([
          Buffer.from(
            '{"format":"seshat-import","version":1,"currency":"BRL","transactions":[{"description":"synthetic-payload',
          ),
          Buffer.from([0xff]),
          Buffer.from('"}]}'),
        ]),
      ),
    ]);
    expect(laughs.statusCode).toBe(201);
    expect(laughs.json()).toMatchObject({
      failureCode: 'unsafe_content',
      status: 'failed',
      totals: { rows: 0 },
    });
    expect(invalidUtf8.statusCode).toBe(201);
    expect(invalidUtf8.json()).toMatchObject({
      failureCode: 'unreadable_content',
      status: 'failed',
      totals: { rows: 0 },
    });
    for (const response of [laughs, invalidUtf8]) {
      expect(response.body).not.toContain('synthetic-payload');
      const stored = await details(response.json<BatchBody>().id);
      expect(stored.rows.items).toEqual([]);
    }
  });

  // Fails if the upload path is kept, the digest or raw file is exposed, or
  // a download route exists.
  it('RF-079 RN-044: keeps only the base name and never exposes the original file', async () => {
    const created = await send('/api/v1/imports', [
      account,
      file('../../../etc/extrato.csv', csv),
    ]);
    expect(created.statusCode).toBe(201);
    const batch = created.json<BatchBody>();
    expect(batch.fileName).toBe('extrato.csv');
    const traversal = await send('/api/v1/imports', [
      account,
      file('..\\..\\Windows\\extrato.csv', `${csv}02/12/2026;x;1,00\n`),
    ]);
    expect(traversal.json<BatchBody>().fileName).toBe('extrato.csv');

    const stored = await app.inject({
      headers: auth(),
      method: 'GET',
      url: `/api/v1/imports/${batch.id}`,
    });
    expect(stored.body).not.toContain('contentSha256');
    expect(stored.body).not.toContain('id;data;descricao;valor');
    expect(stored.body).not.toContain('etc');
    for (const suffix of ['file', 'download', 'original', 'raw']) {
      const response = await app.inject({
        headers: auth(),
        method: 'GET',
        url: `/api/v1/imports/${batch.id}/${suffix}`,
      });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('Synthetic');
    }
  });

  // Fails if a formula-like cell is evaluated, rewritten or accepted as an
  // amount.
  it('RNF-030: keeps CSV formula text (= + - @) as text and refuses it as an amount', async () => {
    const { rows } = await staged(
      `data;descricao;valor\n01/12/2026;"=cmd|' /C calc'!A0";-1,00\n01/12/2026;@SUM(1+1);"=1+1"\n01/12/2026;"+HYPERLINK(""x"")";-2+3\n`,
    );
    expect(rowOf(rows, 1)).toMatchObject({
      description: "=cmd|' /C calc'!A0",
      errors: [],
    });
    expect(rowOf(rows, 2)).toMatchObject({
      description: '@SUM(1+1)',
      errors: [{ code: 'invalid_amount', field: 'amount' }],
    });
    expect(rowOf(rows, 3).description).toBe('+HYPERLINK("x")');
    expect(rowOf(rows, 3).errors).toContainEqual(
      expect.objectContaining({ code: 'invalid_amount', field: 'amount' }),
    );
  });

  // Fails if any import route answers another owner's ids, or changes the
  // batch, its rows or a template on their behalf.
  it('RF-079: answers 404 to another owner on every import route and changes nothing', async () => {
    const { batch, rows } = await staged();
    const row = rowOf(rows, 1);
    const template = await app.inject({
      headers: auth(),
      method: 'POST',
      payload: { format: 'csv', mapping, name: 'Synthetic bank' },
      url: '/api/v1/import-mapping-templates',
    });
    expect(template.statusCode).toBe(201);
    const templateId = template.json<{ id: string }>().id;
    const before = JSON.stringify(await details(batch.id));

    const base = `/api/v1/imports/${batch.id}`;
    const foreign = await Promise.all([
      app.inject({ headers: auth('token-b'), method: 'GET', url: base }),
      app.inject({
        headers: auth('token-b'),
        method: 'PUT',
        payload: {
          amount: '1.00',
          counterpartyName: null,
          description: 'Taken over',
          kind: 'income',
          occurredOn: '2026-11-30',
          version: batch.version,
        },
        url: `${base}/rows/${row.id}`,
      }),
      post(
        `${base}/rows/${row.id}/exclude`,
        { version: batch.version },
        { token: 'token-b' },
      ),
      post(
        `${base}/rows/${row.id}/include`,
        { version: batch.version },
        { token: 'token-b' },
      ),
      post(
        `${base}/rows/${row.id}/duplicate-decision`,
        { decision: 'keep_existing', version: batch.version },
        { token: 'token-b' },
      ),
      post(
        `${base}/confirm`,
        { version: batch.version },
        { key: nextKey(), token: 'token-b' },
      ),
      post(`${base}/discard`, {}, { token: 'token-b' }),
      app.inject({
        headers: auth('token-b'),
        method: 'PUT',
        payload: {
          format: 'csv',
          mapping,
          name: 'Taken over',
          version: 1,
        },
        url: `/api/v1/import-mapping-templates/${templateId}`,
      }),
      app.inject({
        headers: auth('token-b'),
        method: 'DELETE',
        url: `/api/v1/import-mapping-templates/${templateId}`,
      }),
    ]);
    expect(foreign.map((response) => response.statusCode)).toEqual([
      404, 404, 404, 404, 404, 404, 404, 404, 404,
    ]);
    for (const response of foreign) {
      expect(response.body).not.toContain('Synthetic');
    }
    // Another owner's lists are empty and their upload cannot use the
    // template nor the account.
    const lists = await Promise.all(
      ['/api/v1/imports', '/api/v1/import-mapping-templates'].map((url) =>
        app.inject({ headers: auth('token-b'), method: 'GET', url }),
      ),
    );
    expect(lists.map((response) => response.json<unknown>())).toMatchObject([
      { items: [], totalCount: 0 },
      { items: [] },
    ]);
    const borrowed = await send(
      '/api/v1/imports',
      [
        account,
        file('extrato.csv', csv),
        { name: 'templateId', value: templateId },
      ],
      'token-b',
    );
    expect(borrowed.statusCode).toBe(404);

    // The owner cannot reach a row through another of their batches either.
    const sibling = await staged(`${csv}03/12/2026;Synthetic extra;1,00\n`);
    const crossed = await post(
      `/api/v1/imports/${sibling.batch.id}/rows/${row.id}/duplicate-decision`,
      { decision: 'keep_both', version: sibling.batch.version },
    );
    expect(crossed.statusCode).toBe(404);

    expect(JSON.stringify(await details(batch.id))).toBe(before);
    expect(templates.items.get(templateId)?.toSnapshot()).toMatchObject({
      name: 'Synthetic bank',
      version: 1,
    });
    expect(batches.confirmations).toHaveLength(0);
  });

  // Gherkin: preview is neutral; a duplicate is never discarded
  // automatically; the confirmed entries carry the batch. Fails on early
  // effect (a confirmation write before the holder confirms), automatic
  // discard (confirmation passes without a decision) or link loss (an
  // entry written outside the batch).
  it('INV-030 INV-031 INV-032 RF-077 RF-078 CA-015: upload, review, decide and confirm with the batch link, once', async () => {
    const { batch, rows, summary } = await staged();
    expect(batch.status).toBe('preview');
    expect(rowOf(rows, 1).duplicate).toMatchObject({
      decision: null,
      status: 'suspected',
    });
    expect(rowOf(rows, 2).errors).toContainEqual(
      expect.objectContaining({ code: 'invalid_date' }),
    );
    expect(summary).toMatchObject({
      duplicates: { suspected: 1, undecided: 1 },
      invalid: 1,
    });

    // Scenario: preview is neutral — review writes no entry.
    const edit = await app.inject({
      headers: auth(),
      method: 'PUT',
      payload: {
        amount: '40.00',
        counterpartyName: null,
        description: 'Synthetic pharmacy',
        kind: 'expense',
        occurredOn: '2026-02-28',
        version: batch.version,
      },
      url: `/api/v1/imports/${batch.id}/rows/${rowOf(rows, 2).id}`,
    });
    expect(edit.statusCode).toBe(200);
    let version = edit.json<{ batch: BatchBody }>().batch.version;
    expect(batches.confirmations).toHaveLength(0);

    // Scenario: a duplicate is not automatic — confirmation is refused.
    const refused = await post(
      `/api/v1/imports/${batch.id}/confirm`,
      { version },
      { key: nextKey() },
    );
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: { code: 'IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES' },
    });
    expect(batches.confirmations).toHaveLength(0);
    expect((await details(batch.id)).batch).toMatchObject({
      status: 'preview',
      version,
    });

    const decided = await post(
      `/api/v1/imports/${batch.id}/rows/${rowOf(rows, 1).id}/duplicate-decision`,
      { decision: 'keep_both', version },
    );
    expect(decided.statusCode).toBe(200);
    version = decided.json<{ batch: BatchBody }>().batch.version;
    expect(batches.confirmations).toHaveLength(0);

    // Scenario: the link survives — every entry is written with the batch.
    const key = nextKey();
    const confirmed = await post(
      `/api/v1/imports/${batch.id}/confirm`,
      { version },
      { key },
    );
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      batch: { id: batch.id, status: 'confirmed' },
      importedCount: 3,
      skippedCount: 0,
    });
    const [write] = batches.confirmations;
    expect(write?.batch.id).toBe(batch.id);
    expect(
      write?.transactions.map(({ externalId, transaction }) => ({
        accountId: transaction.accountId,
        externalId,
      })),
    ).toEqual([
      { accountId: accountA, externalId: 'FIT-1' },
      { accountId: accountA, externalId: null },
      { accountId: accountA, externalId: null },
    ]);

    // A retry with the same key replays; nothing more is written, and the
    // confirmed batch can no longer be reviewed or discarded.
    const replay = await post(
      `/api/v1/imports/${batch.id}/confirm`,
      { version },
      { key },
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(confirmed.json());
    expect(batches.confirmations).toHaveLength(1);
    const late = await post(
      `/api/v1/imports/${batch.id}/rows/${rowOf(rows, 3).id}/exclude`,
      { version: version + 1 },
    );
    expect(late.statusCode).toBe(422);
    const discard = await post(`/api/v1/imports/${batch.id}/discard`, {});
    expect(discard.statusCode).toBe(422);
    expect((await details(batch.id)).batch.status).toBe('confirmed');
  });
});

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
import type { ImportMappingTemplate } from '@seshat/domain';
import { Currency, ImportBatch } from '@seshat/domain';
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
import { InMemoryImportReview } from './support/in-memory-import-review.js';

const ownerA = '11111111-1111-4111-8111-111111111111';
const ownerB = '22222222-2222-4222-8222-222222222222';
const accountA = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const keyOne = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const keyTwo = '5a7c1e2d-3b4f-4a6e-8d9c-0e1f2a3b4c5d';

/** A plain synthetic ZIP with real CRC-32 values. */
function zip(
  entries: readonly Readonly<{ name: string; data: string | Buffer }>[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw =
      typeof entry.data === 'string' ? Buffer.from(entry.data) : entry.data;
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

const inline = (reference: string, text: string): string =>
  `<c r="${reference}" t="inlineStr"><is><t>${text}</t></is></c>`;
const number = (reference: string, value: string): string =>
  `<c r="${reference}"><v>${value}</v></c>`;

/** A synthetic workbook: sheet "Resumo" first, the statement on "Extrato". */
function workbook(
  extra: readonly Readonly<{ name: string; data: string | Buffer }>[] = [],
): Buffer {
  const statement = [
    `<row r="1">${inline('A1', 'Quando')}${inline('B1', 'O quê')}${inline('C1', 'Quanto')}</row>`,
    `<row r="2">${number('A2', '46326')}${inline('B2', 'Synthetic salary')}${number('C2', '1500')}</row>`,
    `<row r="3">${number('A3', '46327')}${inline('B3', 'Synthetic market')}${number('C3', '-82.349999999999994')}</row>`,
  ].join('');
  const sheet = (rows: string): string =>
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  const worksheetType =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
  const relationship =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip([
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${worksheetType}"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="${worksheetType}"/></Types>`,
      name: '[Content_Types].xml',
    },
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      name: '_rels/.rels',
    },
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${relationship}"><sheets><sheet name="Resumo" sheetId="1" r:id="rId1"/><sheet name="Extrato" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      name: 'xl/workbook.xml',
    },
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${relationship}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`,
      name: 'xl/_rels/workbook.xml.rels',
    },
    {
      data: sheet(`<row r="1">${inline('A1', 'Synthetic summary')}</row>`),
      name: 'xl/worksheets/sheet1.xml',
    },
    { data: sheet(statement), name: 'xl/worksheets/sheet2.xml' },
    ...extra,
  ]);
}

const mapping = {
  columns: { amount: 2, date: 0, description: 1 },
  dateFormat: 'auto',
  decimalConvention: 'auto',
  headerRow: 1,
  sheet: 'Extrato',
  version: 1,
} as const;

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

class InMemoryTemplates implements ImportMappingTemplateRepository {
  public readonly items = new Map<string, ImportMappingTemplate>();

  public insert(
    template: ImportMappingTemplate,
  ): Promise<'saved' | 'duplicate_name'> {
    const name = template.toSnapshot().name;
    const taken = [...this.items.values()].some(
      (item) =>
        item.ownerId === template.ownerId && item.toSnapshot().name === name,
    );
    if (taken) return Promise.resolve('duplicate_name');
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

describe('US-073 XLSX and column mapping (HTTP)', () => {
  let app: NestFastifyApplication;
  let batches: InMemoryImportBatches;
  let templates: InMemoryTemplates;
  let currentOwner: string;
  const actor = {
    execute: vi.fn<ResolveAuthenticatedActorUseCase['execute']>(),
  };
  const accounts = { execute: vi.fn<GetOwnedAccountUseCase['execute']>() };

  beforeEach(async (): Promise<void> => {
    batches = new InMemoryImportBatches();
    templates = new InMemoryTemplates();
    currentOwner = ownerA;
    actor.execute.mockReset();
    actor.execute.mockImplementation(() =>
      Promise.resolve({ id: currentOwner } as never),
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

  function send(
    url: string,
    parts: readonly Part[],
    key: string = keyOne,
  ): ReturnType<NestFastifyApplication['inject']> {
    const body = multipart(parts);
    return app.inject({
      headers: {
        ...body.headers,
        authorization: 'Bearer token-a',
        'idempotency-key': key,
      },
      method: 'POST',
      payload: body.payload,
      url,
    });
  }

  const file = (filename: string, content: Buffer | string): Part => ({
    content: typeof content === 'string' ? Buffer.from(content) : content,
    filename,
    name: 'file',
  });
  const account: Part = { name: 'accountId', value: accountA };

  async function rowsOf(batchId: string): Promise<unknown> {
    const details = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: `/api/v1/imports/${batchId}`,
    });
    expect(details.statusCode).toBe(200);
    return details.json<{ rows: unknown }>().rows;
  }

  async function saveTemplate(): Promise<string> {
    const response = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'POST',
      payload: { format: 'xlsx', mapping, name: '  Synthetic workbook  ' },
      url: '/api/v1/import-mapping-templates',
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ id: string }>().id;
  }

  it('inspects an XLSX in memory and stores nothing', async () => {
    const response = await send('/api/v1/imports/inspect', [
      file('extrato.xlsx', workbook()),
    ]);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      bankTemplate: null,
      failureCode: null,
      format: 'xlsx',
      mappingApplicable: true,
      sheets: [
        { columns: ['Synthetic summary'], name: 'Resumo', sampleRows: [] },
        {
          columns: ['Quando', 'O quê', 'Quanto'],
          name: 'Extrato',
          sampleRows: [
            ['46326', 'Synthetic salary', '1500'],
            ['46327', 'Synthetic market', '-82.349999999999994'],
          ],
        },
      ],
      suggestedMapping: null,
    });
    expect(batches.stageCalls).toBe(0);
    expect(templates.items.size).toBe(0);
  });

  it('stages an XLSX with an explicit mapping and keeps it on the batch', async () => {
    const response = await send('/api/v1/imports', [
      account,
      { name: 'mapping', value: JSON.stringify(mapping) },
      file('extrato.xlsx', workbook()),
    ]);
    expect(response.statusCode).toBe(201);
    const batch = response.json<{ id: string }>();
    expect(batch).toMatchObject({
      format: 'xlsx',
      mapping,
      mappingTemplateId: null,
      status: 'preview',
      totals: { invalid: 0, rows: 2, valid: 2 },
    });
    expect(await rowsOf(batch.id)).toMatchObject({
      items: [
        { amount: '1500.00', kind: 'income', occurredOn: '2026-10-31' },
        { amount: '82.35', kind: 'expense', occurredOn: '2026-11-01' },
      ],
    });
  });

  it('stages an XLSX through a saved template and records the template', async () => {
    const templateId = await saveTemplate();
    const listed = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'GET',
      url: '/api/v1/import-mapping-templates',
    });
    expect(listed.json()).toMatchObject({
      items: [{ id: templateId, name: 'Synthetic workbook', version: 1 }],
    });
    const response = await send('/api/v1/imports', [
      account,
      { name: 'templateId', value: templateId },
      file('extrato.xlsx', workbook()),
    ]);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      mapping,
      mappingTemplateId: templateId,
      totals: { rows: 2, valid: 2 },
    });
  });

  it('answers 404 for a template of another owner, on upload and update', async () => {
    const templateId = await saveTemplate();
    currentOwner = ownerB;
    accounts.execute.mockImplementation(() =>
      Promise.resolve({
        initialBalance: { currency: Currency.create('BRL', 2) },
        lifecycle: 'active',
      } as never),
    );
    const upload = await send('/api/v1/imports', [
      account,
      { name: 'templateId', value: templateId },
      file('extrato.xlsx', workbook()),
    ]);
    expect(upload.statusCode).toBe(404);
    const update = await app.inject({
      headers: { authorization: 'Bearer token-b' },
      method: 'PUT',
      payload: { format: 'xlsx', mapping, name: 'Taken', version: 1 },
      url: `/api/v1/import-mapping-templates/${templateId}`,
    });
    expect(update.statusCode).toBe(404);
    expect(batches.stageCalls).toBe(0);
  });

  it('answers 404 when another owner deletes a template, and keeps it', async () => {
    const templateId = await saveTemplate();
    currentOwner = ownerB;
    const removed = await app.inject({
      headers: { authorization: 'Bearer token-b' },
      method: 'DELETE',
      url: `/api/v1/import-mapping-templates/${templateId}`,
    });
    expect(removed.statusCode).toBe(404);
    expect(templates.items.has(templateId)).toBe(true);
    currentOwner = ownerA;
    const own = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'DELETE',
      url: `/api/v1/import-mapping-templates/${templateId}`,
    });
    expect(own.statusCode).toBe(204);
    expect(templates.items.size).toBe(0);
  });

  it('answers 422 for a template of another format', async () => {
    const templateId = await saveTemplate();
    const response = await send('/api/v1/imports', [
      account,
      { name: 'templateId', value: templateId },
      file('extrato.csv', 'Quando;O quê;Quanto\n01/11/2026;x;1,00\n'),
    ]);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      error: { code: 'IMPORT_TEMPLATE_FORMAT_MISMATCH' },
    });
    expect(batches.stageCalls).toBe(0);
  });

  it('answers 400 for a sheet in a CSV mapping or template', async () => {
    const upload = await send('/api/v1/imports', [
      account,
      { name: 'mapping', value: JSON.stringify(mapping) },
      file('extrato.csv', 'Quando;O quê;Quanto\n01/11/2026;x;1,00\n'),
    ]);
    expect(upload.statusCode).toBe(400);
    const template = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'POST',
      payload: { format: 'csv', mapping, name: 'Synthetic CSV' },
      url: '/api/v1/import-mapping-templates',
    });
    expect(template.statusCode).toBe(400);
    expect(batches.stageCalls).toBe(0);
    expect(templates.items.size).toBe(0);
  });

  it('answers 409 for a stale template version and a reused name', async () => {
    const templateId = await saveTemplate();
    const stale = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'PUT',
      payload: { format: 'xlsx', mapping, name: 'Renamed', version: 3 },
      url: `/api/v1/import-mapping-templates/${templateId}`,
    });
    expect(stale.statusCode).toBe(409);
    const again = await app.inject({
      headers: { authorization: 'Bearer token-a' },
      method: 'POST',
      payload: { format: 'xlsx', mapping, name: 'Synthetic workbook' },
      url: '/api/v1/import-mapping-templates',
    });
    expect(again.statusCode).toBe(409);
  });

  it('rejects a mapping and a template together, and a malformed mapping', async () => {
    const both = await send('/api/v1/imports', [
      account,
      { name: 'mapping', value: JSON.stringify(mapping) },
      { name: 'templateId', value: keyTwo },
      file('extrato.xlsx', workbook()),
    ]);
    expect(both.statusCode).toBe(400);
    const malformed = await send('/api/v1/imports', [
      account,
      {
        name: 'mapping',
        value: JSON.stringify({ ...mapping, values: ['1500'] }),
      },
      file('extrato.xlsx', workbook()),
    ]);
    expect(malformed.statusCode).toBe(400);
    expect(batches.stageCalls).toBe(0);
  });

  it('refuses a zip bomb with a safe 4xx and stores nothing', async () => {
    const bomb = workbook([
      { data: Buffer.alloc(20 * 1024 * 1024), name: 'xl/media/padding.bin' },
    ]);
    expect(bomb.byteLength).toBeLessThan(5 * 1024 * 1024);
    for (const [url, fields] of [
      ['/api/v1/imports/inspect', []],
      ['/api/v1/imports', [account]],
    ] as const) {
      const response = await send(url, [...fields, file('extrato.xlsx', bomb)]);
      expect(response.statusCode).toBe(415);
      expect(response.json()).toMatchObject({
        error: { code: 'IMPORT_UNSUPPORTED_FILE' },
      });
    }
    expect(batches.stageCalls).toBe(0);
  });

  it('stages a CSV with unknown headers once a mapping is given', async () => {
    const csv = 'Quando;O quê;Quanto\n01/11/2026;Synthetic rent;-1.234,56\n';
    const without = await send('/api/v1/imports', [
      account,
      file('extrato.csv', csv),
    ]);
    expect(without.json()).toMatchObject({
      failureCode: 'unknown_columns',
      status: 'failed',
    });
    const response = await send(
      '/api/v1/imports',
      [
        account,
        {
          name: 'mapping',
          value: JSON.stringify({
            ...mapping,
            decimalConvention: 'pt-BR',
            sheet: undefined,
          }),
        },
        file('extrato.csv', csv),
      ],
      keyTwo,
    );
    expect(response.statusCode).toBe(201);
    const batch = response.json<{ id: string }>();
    expect(batch).toMatchObject({ status: 'preview', totals: { valid: 1 } });
    expect(await rowsOf(batch.id)).toMatchObject({
      items: [{ amount: '1234.56', kind: 'expense', occurredOn: '2026-11-01' }],
    });
  });
});

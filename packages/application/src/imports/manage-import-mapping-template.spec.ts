import {
  canonicalImportMappingJson,
  Currency,
  ImportMappingTemplate,
  parseImportMapping,
  type ImportBatch,
  type ImportMapping,
} from '@seshat/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import type {
  ImportBatchRepository,
  ImportMappingTemplateRepository,
  MappingTemplateWrite,
  StatementParseInput,
  StatementParseResult,
} from './import-ports.js';
import {
  CreateImportBatchUseCase,
  ImportFileRejectedError,
  ImportMappingNotApplicableError,
  ImportMappingTemplateFormatMismatchError,
  InspectImportFileUseCase,
  OwnedImportAccountDirectory,
  StatementParserRegistry,
} from './manage-import-batch.js';
import {
  CreateImportMappingTemplateUseCase,
  DeleteOwnedImportMappingTemplateUseCase,
  GetOwnedImportMappingTemplateUseCase,
  ImportMappingTemplateConflictError,
  ImportMappingTemplateNameTakenError,
  ImportMappingTemplateNotFoundError,
  ListOwnedImportMappingTemplatesUseCase,
  UpdateOwnedImportMappingTemplateUseCase,
} from './manage-import-mapping-template.js';

const ownerA = 'owner-a';
const ownerB = 'owner-b';
const accountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const mapping: ImportMapping = parseImportMapping({
  columns: { amount: 2, date: 0, description: 1 },
  dateFormat: 'auto',
  decimalConvention: 'pt-BR',
  headerRow: 1,
  version: 1,
});

class InMemoryTemplates implements ImportMappingTemplateRepository {
  public readonly items = new Map<string, ImportMappingTemplate>();

  public insert(
    template: ImportMappingTemplate,
  ): Promise<'saved' | 'duplicate_name'> {
    if (this.nameTaken(template)) return Promise.resolve('duplicate_name');
    this.items.set(
      template.id,
      ImportMappingTemplate.restore(template.toSnapshot()),
    );
    return Promise.resolve('saved');
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportMappingTemplate | null> {
    const item = this.items.get(id);
    return Promise.resolve(
      item?.ownerId === ownerId
        ? ImportMappingTemplate.restore(item.toSnapshot())
        : null,
    );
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
    if (this.nameTaken(template)) return Promise.resolve('duplicate_name');
    this.items.set(
      template.id,
      ImportMappingTemplate.restore(template.toSnapshot()),
    );
    return Promise.resolve('saved');
  }

  public deleteForOwner(id: string, ownerId: string): Promise<boolean> {
    if (this.items.get(id)?.ownerId !== ownerId) return Promise.resolve(false);
    this.items.delete(id);
    return Promise.resolve(true);
  }

  private nameTaken(template: ImportMappingTemplate): boolean {
    const snapshot = template.toSnapshot();
    return [...this.items.values()].some((item) => {
      const other = item.toSnapshot();
      return (
        other.id !== snapshot.id &&
        other.ownerId === snapshot.ownerId &&
        other.name === snapshot.name
      );
    });
  }
}

describe('import mapping templates (US-073, RF-076)', () => {
  let templates: InMemoryTemplates;
  let sequence: number;
  const clock = { now: (): Date => new Date('2026-12-09T10:00:00.000Z') };
  const ids = {
    generate: (): string => {
      sequence += 1;
      return `template-${String(sequence)}`;
    },
  };
  const create = (
    name: string,
    actorId = ownerA,
  ): Promise<ImportMappingTemplate> =>
    new CreateImportMappingTemplateUseCase(templates, clock, ids).execute({
      actorId,
      format: 'csv',
      mapping,
      name,
    });

  beforeEach(() => {
    templates = new InMemoryTemplates();
    sequence = 0;
  });

  it('creates, lists, updates and deletes an owned template', async () => {
    const created = await create('Synthetic bank');
    expect(
      await new ListOwnedImportMappingTemplatesUseCase(templates).execute({
        actorId: ownerA,
      }),
    ).toHaveLength(1);
    const updated = await new UpdateOwnedImportMappingTemplateUseCase(
      templates,
      clock,
    ).execute({
      actorId: ownerA,
      format: 'xlsx',
      mapping,
      name: 'Synthetic card',
      templateId: created.id,
      version: 1,
    });
    expect(updated.toSnapshot()).toMatchObject({
      format: 'xlsx',
      name: 'Synthetic card',
      version: 2,
    });
    await new DeleteOwnedImportMappingTemplateUseCase(templates).execute({
      actorId: ownerA,
      templateId: created.id,
    });
    expect(templates.items.size).toBe(0);
  });

  it('hides templates of another owner', async () => {
    const created = await create('Synthetic bank');
    await expect(
      new GetOwnedImportMappingTemplateUseCase(templates).execute({
        actorId: ownerB,
        templateId: created.id,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNotFoundError);
    await expect(
      new UpdateOwnedImportMappingTemplateUseCase(templates, clock).execute({
        actorId: ownerB,
        format: 'csv',
        mapping,
        name: 'Taken over',
        templateId: created.id,
        version: 1,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNotFoundError);
    await expect(
      new DeleteOwnedImportMappingTemplateUseCase(templates).execute({
        actorId: ownerB,
        templateId: created.id,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNotFoundError);
    expect(templates.items.size).toBe(1);
  });

  it('rejects a stale version and a name taken by the same owner', async () => {
    const first = await create('Synthetic bank');
    await create('Synthetic card');
    await create('Synthetic bank', ownerB);
    const update = new UpdateOwnedImportMappingTemplateUseCase(
      templates,
      clock,
    );
    await expect(
      update.execute({
        actorId: ownerA,
        format: 'csv',
        mapping,
        name: 'Renamed',
        templateId: first.id,
        version: 7,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateConflictError);
    await expect(
      update.execute({
        actorId: ownerA,
        format: 'csv',
        mapping,
        name: 'Synthetic card',
        templateId: first.id,
        version: 1,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNameTakenError);
    await expect(create('Synthetic card')).rejects.toBeInstanceOf(
      ImportMappingTemplateNameTakenError,
    );
  });
});

describe('mapping on upload and inspection (US-073)', () => {
  let templates: InMemoryTemplates;
  let received: StatementParseInput[];
  let staged: ImportBatch[];
  let payloads: unknown[];
  const parsed: StatementParseResult = {
    ok: true,
    rows: [{ amount: '1', date: '2026-11-01', description: 'x', rowNumber: 1 }],
  };
  const batches = (): ImportBatchRepository =>
    ({
      findDuplicateCandidates: () => Promise.resolve([]),
      findIdempotentResponse: (request: { payload: unknown }) => {
        payloads.push(request.payload);
        return Promise.resolve(null);
      },
      stageAtomically: (
        _request: unknown,
        batch: ImportBatch,
        _rows: unknown,
        serialize: (value: ImportBatch) => string,
      ) => {
        staged.push(batch);
        return Promise.resolve(serialize(batch));
      },
    }) as unknown as ImportBatchRepository;
  const registry = new StatementParserRegistry(
    (['csv', 'xlsx', 'ofx'] as const).map((format) => ({
      format,
      parse: (input: StatementParseInput) => {
        received.push(input);
        return parsed;
      },
      preview: () => ({
        ok: true as const,
        sheets: [{ columns: ['Data'], name: 'CSV', sampleRows: [] }],
        suggestedMapping: null,
      }),
    })),
  );
  let format: 'csv' | 'xlsx' | 'ofx';
  const useCase = (): CreateImportBatchUseCase =>
    new CreateImportBatchUseCase(
      batches(),
      new OwnedImportAccountDirectory({
        execute: () =>
          Promise.resolve({
            initialBalance: { currency: Currency.create('BRL', 2) },
            lifecycle: 'active',
          } as never),
      }),
      { inspect: () => ({ format, ok: true }) },
      registry,
      { sha256Hex: () => 'c'.repeat(64) },
      { now: () => new Date('2026-12-09T10:00:00.000Z') },
      { generate: () => '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' },
      templates,
    );
  const command = {
    accountId,
    actorId: ownerA,
    bytes: new Uint8Array([1]),
    fileName: 'extrato.xlsx',
    idempotencyKey: '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10',
  };

  beforeEach(async () => {
    templates = new InMemoryTemplates();
    received = [];
    staged = [];
    payloads = [];
    format = 'xlsx';
    await templates.insert(
      ImportMappingTemplate.create({
        at: new Date('2026-12-09T09:00:00.000Z'),
        format: 'xlsx',
        id: 'template-x',
        mapping: { ...mapping, sheet: 'Extrato' },
        name: 'Synthetic workbook',
        ownerId: ownerA,
      }),
    );
  });

  it('passes an explicit mapping to the parser and keeps it on the batch', async () => {
    const batch = await useCase().execute({ ...command, mapping });
    expect(received[0]?.mapping).toEqual(mapping);
    expect(batch.toSnapshot()).toMatchObject({
      mapping,
      mappingTemplateId: null,
    });
    expect(payloads[0]).toHaveProperty(
      'mapping',
      canonicalImportMappingJson(mapping),
    );
  });

  it('applies an owned template and records its id', async () => {
    const batch = await useCase().execute({
      ...command,
      templateId: 'template-x',
    });
    expect(received[0]?.mapping).toMatchObject({ sheet: 'Extrato' });
    expect(batch.toSnapshot().mappingTemplateId).toBe('template-x');
  });

  it('refuses another owner template and a template of another format', async () => {
    await expect(
      useCase().execute({
        ...command,
        actorId: ownerB,
        templateId: 'template-x',
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNotFoundError);
    format = 'csv';
    await expect(
      useCase().execute({ ...command, templateId: 'template-x' }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateFormatMismatchError);
    expect(staged).toHaveLength(0);
  });

  it('refuses a sheet in a CSV mapping before staging', async () => {
    format = 'csv';
    await expect(
      useCase().execute({
        ...command,
        mapping: { ...mapping, sheet: 'Plan1' },
      }),
    ).rejects.toBeInstanceOf(ImportMappingNotApplicableError);
    expect(received).toHaveLength(0);
    expect(staged).toHaveLength(0);
  });

  it('ignores a mapping for OFX', async () => {
    format = 'ofx';
    const batch = await useCase().execute({ ...command, mapping });
    expect(received[0]?.mapping).toBeNull();
    expect(batch.toSnapshot().mapping).toBeNull();
    expect(payloads[0]).not.toHaveProperty('mapping');
  });

  it('inspects a tabular file without staging anything', () => {
    const inspect = new InspectImportFileUseCase(
      { inspect: () => ({ format: 'csv', ok: true }) },
      registry,
    );
    expect(
      inspect.execute({ bytes: new Uint8Array([1]), fileName: 'a.csv' }),
    ).toEqual({
      bankTemplate: null,
      failureCode: null,
      format: 'csv',
      mappingApplicable: true,
      sheets: [{ columns: ['Data'], name: 'CSV', sampleRows: [] }],
      suggestedMapping: null,
    });
    expect(
      new InspectImportFileUseCase(
        { inspect: () => ({ format: 'ofx', ok: true }) },
        registry,
      ).execute({ bytes: new Uint8Array([1]), fileName: 'a.ofx' }),
    ).toMatchObject({ mappingApplicable: false, sheets: [] });
    expect(() =>
      new InspectImportFileUseCase(
        { inspect: () => ({ ok: false, reason: 'macro_enabled' }) },
        registry,
      ).execute({ bytes: new Uint8Array([1]), fileName: 'a.xlsx' }),
    ).toThrow(ImportFileRejectedError);
    expect(staged).toHaveLength(0);
  });
});

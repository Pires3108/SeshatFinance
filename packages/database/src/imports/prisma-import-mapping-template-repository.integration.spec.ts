import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CreateImportBatchUseCase,
  CreateImportMappingTemplateUseCase,
  ImportMappingTemplateConflictError,
  ImportMappingTemplateNameTakenError,
  ImportMappingTemplateNotFoundError,
  StatementParserRegistry,
  UpdateOwnedImportMappingTemplateUseCase,
  type StatementParseInput,
} from '@seshat/application';
import {
  Currency,
  parseImportMapping,
  stagedRowError,
  type ImportMappingTemplate,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaImportBatchRepository } from './prisma-import-batch-repository.js';
import { PrismaImportMappingTemplateRepository } from './prisma-import-mapping-template-repository.js';

const ownerId = '44444444-4444-4444-8444-444444444444';
const otherId = '55555555-5555-4555-8555-555555555555';
const brl = Currency.create('BRL', 2);
const mapping = parseImportMapping({
  columns: { amount: 2, date: 0, description: 1 },
  dateFormat: 'auto',
  decimalConvention: 'auto',
  headerRow: 1,
  sheet: 'Extrato',
  version: 1,
});

describe('import mapping templates in PostgreSQL (US-073, RF-076, INV-030)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  const clock = { now: (): Date => new Date('2026-12-09T10:00:00.000Z') };
  const ids = { generate: (): string => randomUUID() };

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const migrationClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await migrationClient.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await migrationClient.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    await migrationClient.end();
    client = createPrismaClient(container.getConnectionUri());
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  const templates = (): PrismaImportMappingTemplateRepository =>
    new PrismaImportMappingTemplateRepository(prisma());
  const create = (
    name: string,
    owner = ownerId,
  ): Promise<ImportMappingTemplate> =>
    new CreateImportMappingTemplateUseCase(templates(), clock, ids).execute({
      actorId: owner,
      format: 'xlsx',
      mapping,
      name,
    });

  it('stores the canonical mapping, scoped to its owner', async () => {
    const template = await create('Synthetic workbook');
    const row = await prisma().importMappingTemplate.findUniqueOrThrow({
      where: { id: template.id },
    });
    expect(row.columnMap).toEqual(mapping);
    expect(
      (await templates().findByIdForOwner(template.id, ownerId))?.toSnapshot(),
    ).toMatchObject({ mapping, name: 'Synthetic workbook', version: 1 });
    expect(await templates().findByIdForOwner(template.id, otherId)).toBeNull();
    expect(await templates().listForOwner(otherId)).toEqual([]);
    expect(await templates().deleteForOwner(template.id, otherId)).toBe(false);
    await expect(
      new UpdateOwnedImportMappingTemplateUseCase(templates(), clock).execute({
        actorId: otherId,
        format: 'xlsx',
        mapping,
        name: 'Taken over',
        templateId: template.id,
        version: 1,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNotFoundError);
  });

  it('keeps names unique per owner and versions optimistic', async () => {
    const first = await create('Synthetic bank');
    await create('Synthetic card');
    await create('Synthetic bank', otherId);
    await expect(create('Synthetic bank')).rejects.toBeInstanceOf(
      ImportMappingTemplateNameTakenError,
    );
    const update = new UpdateOwnedImportMappingTemplateUseCase(
      templates(),
      clock,
    );
    await expect(
      update.execute({
        actorId: ownerId,
        format: 'xlsx',
        mapping,
        name: 'Synthetic card',
        templateId: first.id,
        version: 1,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNameTakenError);
    const renamed = await update.execute({
      actorId: ownerId,
      format: 'xlsx',
      mapping,
      name: 'Synthetic bank v2',
      templateId: first.id,
      version: 1,
    });
    expect(renamed.version).toBe(2);
    expect(await templates().save(renamed, 1)).toBe('conflict');
    await expect(
      update.execute({
        actorId: ownerId,
        format: 'xlsx',
        mapping,
        name: 'Stale',
        templateId: first.id,
        version: 1,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateConflictError);
  });

  it('stages an XLSX batch through a template without touching transactions or balances', async () => {
    const accountId = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, updated_at) VALUES (${accountId}::uuid, ${ownerId}::uuid, 'Synthetic', 'checking-account', 10000, 'BRL', 2, ${clock.now()})`;
    const template = await create('Synthetic statement');
    const transactionsBefore = await prisma().transaction.count();
    const balanceBefore = await prisma().account.findUniqueOrThrow({
      where: { id: accountId },
    });
    const received: StatementParseInput[] = [];
    const batches = new PrismaImportBatchRepository(prisma());
    const batch = await new CreateImportBatchUseCase(
      batches,
      {
        isCardAccount: () => Promise.resolve(false),
        activeAccountCurrency: (owner: string) =>
          Promise.resolve(owner === ownerId ? brl : null),
      },
      { inspect: () => ({ format: 'xlsx', ok: true }) },
      new StatementParserRegistry([
        {
          format: 'xlsx',
          parse: (input) => {
            received.push(input);
            // Rows as XlsxStatementParser maps them; the second is a formula.
            return {
              ok: true,
              rows: [
                {
                  amount: '1500',
                  date: '2026-10-31',
                  description: 'Synthetic salary',
                  rowNumber: 1,
                },
                {
                  amount: '0',
                  date: '2026-11-01',
                  description: 'Synthetic total',
                  issues: [{ code: 'formula_cell', field: 'amount' }],
                  rowNumber: 2,
                },
              ],
            };
          },
        },
      ]),
      { sha256Hex: () => 'e'.repeat(64) },
      clock,
      ids,
      templates(),
    ).execute({
      accountId,
      actorId: ownerId,
      bytes: new Uint8Array([1]),
      fileName: 'extrato.xlsx',
      idempotencyKey: randomUUID(),
      templateId: template.id,
    });
    expect(received[0]?.mapping).toEqual(mapping);
    const stored = await batches.findByIdForOwner(batch.id, ownerId);
    expect(stored?.toSnapshot()).toMatchObject({
      format: 'xlsx',
      mapping,
      mappingTemplateId: template.id,
      totals: { invalid: 1, rows: 2, valid: 1 },
    });
    const page = await batches.listRowsForOwner(batch.id, ownerId, {
      limit: 10,
      offset: 0,
    });
    expect(page.rows[1]?.errors).toEqual([
      stagedRowError('formula_cell', 'amount'),
    ]);
    // The snapshot outlives its template.
    expect(await templates().deleteForOwner(template.id, ownerId)).toBe(true);
    expect(
      (await batches.findByIdForOwner(batch.id, ownerId))?.toSnapshot()
        .mappingTemplateId,
    ).toBe(template.id);
    expect(await prisma().transaction.count()).toBe(transactionsBefore);
    expect(
      await prisma().account.findUniqueOrThrow({ where: { id: accountId } }),
    ).toEqual(balanceBefore);
  });
});

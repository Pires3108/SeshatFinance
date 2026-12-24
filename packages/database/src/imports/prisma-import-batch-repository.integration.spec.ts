import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CreateImportBatchUseCase,
  DiscardOwnedImportBatchUseCase,
  GetOwnedImportBatchUseCase,
  IdempotencyConflictError,
  ListOwnedImportBatchesUseCase,
  PurgeAbandonedImportStagingUseCase,
  StatementParserRegistry,
  type CreateImportBatchCommand,
  type StatementParseResult,
} from '@seshat/application';
import {
  Currency,
  stagedRowError,
  type ImportFormat,
  type RawStatementRow,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaImportBatchRepository } from './prisma-import-batch-repository.js';

const ownerId = '33333333-3333-4333-8333-333333333333';
const otherId = '22222222-2222-4222-8222-222222222222';
const brl = Currency.create('BRL', 2);

describe('import batches in PostgreSQL (US-071, US-072, RN-038, INV-030)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let now = new Date('2026-12-08T10:00:00.000Z');
  let parsed: StatementParseResult = { ok: true, rows: [] };
  let digest = 'a'.repeat(64);
  let format: ImportFormat = 'csv';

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

  const repository = (): PrismaImportBatchRepository =>
    new PrismaImportBatchRepository(prisma());
  const clock = { now: (): Date => now };
  const useCase = (): CreateImportBatchUseCase =>
    new CreateImportBatchUseCase(
      repository(),
      {
        isCardAccount: () => Promise.resolve(false),
        activeAccountCurrency: (owner: string) =>
          Promise.resolve(owner === ownerId ? brl : null),
      },
      { inspect: () => ({ format, ok: true }) },
      new StatementParserRegistry([
        { format: 'csv', parse: () => parsed },
        { format: 'ofx', parse: () => parsed },
        { format: 'pdf', parse: () => Promise.resolve(parsed) },
      ]),
      { sha256Hex: () => digest },
      clock,
      { generate: (): string => randomUUID() },
    );

  async function account(owner = ownerId): Promise<string> {
    const id = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, updated_at) VALUES (${id}::uuid, ${owner}::uuid, 'Synthetic', 'checking-account', 10000, 'BRL', 2, ${now})`;
    return id;
  }

  function rows(count: number): RawStatementRow[] {
    return Array.from({ length: count }, (_, index) => ({
      amount: index % 2 === 0 ? '-12.34' : '1000',
      counterpartyName: 'Synthetic payee',
      date: index === 2 ? 'not-a-date' : '2026-11-30',
      description: `Synthetic row ${String(index + 1)}`,
      externalId: `ext-${String(index + 1)}`,
      rowNumber: index + 1,
    }));
  }

  async function insertBatch(
    accountId: string,
    state: Readonly<{
      status: 'confirmed' | 'discarded';
      updatedAt: Date;
      discardedAt: Date | null;
      rows: number;
    }>,
  ): Promise<string> {
    const id = randomUUID();
    await prisma().importBatch.create({
      data: {
        accountId,
        confirmedAt: state.status === 'confirmed' ? state.updatedAt : null,
        contentSha256: 'f'.repeat(64),
        createdAt: state.updatedAt,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        discardedAt: state.discardedAt,
        fileName: 'synthetic.csv',
        format: 'csv',
        id,
        invalidRows: 0,
        ownerId,
        rows: {
          create: Array.from({ length: state.rows }, (_, index) => ({
            amountMinorUnits: '1000',
            description: 'Synthetic staged row',
            id: randomUUID(),
            kind: 'expense',
            occurredOn: new Date('2026-10-30T00:00:00Z'),
            rowNumber: index + 1,
          })),
        },
        status: state.status,
        totalRows: state.rows,
        updatedAt: state.updatedAt,
        validRows: state.rows,
        version: 7,
      },
    });
    return id;
  }

  function command(accountId: string): CreateImportBatchCommand {
    return {
      accountId,
      actorId: ownerId,
      bytes: new Uint8Array([1]),
      fileName: 'extrato.csv',
      idempotencyKey: randomUUID(),
    };
  }

  async function transactionCount(): Promise<number> {
    return prisma().transaction.count();
  }

  it('stages normalized rows atomically without touching transactions or balances', async () => {
    const accountId = await account();
    const before = await transactionCount();
    const balanceBefore = await prisma().account.findUniqueOrThrow({
      where: { id: accountId },
    });
    parsed = { ok: true, rows: rows(3) };
    digest = '1'.repeat(64);
    const batch = await useCase().execute(command(accountId));
    expect(batch.toSnapshot()).toMatchObject({
      status: 'preview',
      totals: { invalid: 1, rows: 3, valid: 2 },
    });
    const details = await new GetOwnedImportBatchUseCase(repository()).execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(details.batch.toSnapshot()).toEqual(batch.toSnapshot());
    expect(details.rows.totalCount).toBe(3);
    expect(details.rows.rows[0]).toMatchObject({
      amount: '12.34',
      counterpartyName: 'Synthetic payee',
      errors: [],
      externalId: 'ext-1',
      kind: 'expense',
      occurredOn: '2026-11-30',
      rowNumber: 1,
    });
    expect(details.rows.rows[1]).toMatchObject({
      amount: '1000.00',
      kind: 'income',
    });
    expect(details.rows.rows[2]).toMatchObject({
      errors: [stagedRowError('invalid_date')],
      occurredOn: null,
    });
    const stored = await prisma().importStagedRow.findFirstOrThrow({
      where: { batchId: batch.id, rowNumber: 3 },
    });
    expect(stored.validationErrors).toEqual([
      { code: 'invalid_date', field: 'date' },
    ]);
    expect(await transactionCount()).toBe(before);
    expect(
      await prisma().account.findUniqueOrThrow({ where: { id: accountId } }),
    ).toEqual(balanceBefore);
  });

  it('stages an OFX batch without touching transactions or balances', async () => {
    const accountId = await account();
    const before = await transactionCount();
    const balanceBefore = await prisma().account.findUniqueOrThrow({
      where: { id: accountId },
    });
    // Rows as OfxStatementParser reads them: FITID, CURDEF on each row.
    parsed = {
      ok: true,
      rows: [
        {
          amount: '1500.00',
          counterpartyName: 'Synthetic Employer',
          currency: 'BRL',
          date: '2026-11-05',
          description: 'Synthetic salary',
          externalId: 'SYN-OFX-1',
          rowNumber: 1,
        },
        {
          amount: '-82.35',
          counterpartyName: null,
          currency: 'BRL',
          date: '2026-11-30',
          description: 'Synthetic market',
          externalId: 'SYN-OFX-2',
          rowNumber: 2,
        },
      ],
    };
    digest = '7'.repeat(64);
    format = 'ofx';
    try {
      const batch = await useCase().execute({
        ...command(accountId),
        fileName: 'extrato.ofx',
      });
      expect(batch.toSnapshot()).toMatchObject({
        format: 'ofx',
        status: 'preview',
        totals: { invalid: 0, rows: 2, valid: 2 },
      });
      expect(
        await prisma().importStagedRow.findMany({
          orderBy: { rowNumber: 'asc' },
          select: { externalId: true, kind: true },
          where: { batchId: batch.id },
        }),
      ).toEqual([
        { externalId: 'SYN-OFX-1', kind: 'income' },
        { externalId: 'SYN-OFX-2', kind: 'expense' },
      ]);
    } finally {
      format = 'csv';
    }
    expect(await transactionCount()).toBe(before);
    expect(await prisma().transaction.count({ where: { accountId } })).toBe(0);
    expect(
      await prisma().account.findUniqueOrThrow({ where: { id: accountId } }),
    ).toEqual(balanceBefore);
  });

  it('keeps the bank template of a batch as codes, applied or not (US-079, ADR-057)', async () => {
    const accountId = await account();
    const bankTemplate = {
      balanceCheck: { result: 'mismatched', rows: [1] },
      confidence: 'medium',
      evidence: ['document_title', 'header_fields', 'column_titles'],
      status: 'applied',
      template: 'inter-account',
      version: 1,
    } as const;
    parsed = {
      bankTemplate,
      ok: true,
      rows: [
        {
          amount: '-82.35',
          currency: 'BRL',
          date: '2026-12-05',
          description: 'Synthetic market',
          rowNumber: 1,
        },
      ],
    };
    digest = '7'.repeat(64);
    const batch = await useCase().execute(command(accountId));
    expect(batch.toSnapshot()).toMatchObject({
      bankTemplate,
      status: 'preview',
    });
    const stored = await repository().findByIdForOwner(batch.id, ownerId);
    expect(stored?.toSnapshot()).toEqual(batch.toSnapshot());

    // A file that was not read still tells which layout it resembles.
    const changed = {
      ...bankTemplate,
      balanceCheck: { result: 'unavailable', rows: [] },
      status: 'layout_changed',
    } as const;
    parsed = {
      bankTemplate: changed,
      ok: false,
      reason: 'unknown_columns',
    };
    digest = '6'.repeat(64);
    const failed = await useCase().execute({
      ...command(accountId),
      idempotencyKey: randomUUID(),
    });
    expect(
      (await repository().findByIdForOwner(failed.id, ownerId))?.toSnapshot(),
    ).toMatchObject({ bankTemplate: changed, status: 'failed' });
    // The database refuses a template on a format that has none.
    await expect(
      prisma().importBatch.update({
        data: { format: 'json' },
        where: { id: batch.id },
      }),
    ).rejects.toThrow();
  });

  it('stages a PDF with the pages and positions read, and nothing else of it (US-077, ADR-052)', async () => {
    const accountId = await account();
    const before = await transactionCount();
    const extraction = {
      confidence: 'medium',
      page: 1,
      x: 40,
      y: 120,
    } as const;
    const document = {
      notices: [
        { lines: [3, 9], page: 1, reason: 'summary_lines' },
        { page: 2, reason: 'no_rows' },
      ],
      pageCount: 2,
    } as const;
    parsed = {
      document,
      ok: true,
      rows: [
        {
          amount: '-82.35',
          currency: 'BRL',
          date: '2026-12-05',
          description: 'Synthetic market',
          extraction,
          rowNumber: 1,
        },
        {
          amount: '10.00',
          date: '2026-12-06',
          description: 'Synthetic unclear',
          extraction: { ...extraction, confidence: 'low', y: 134 },
          issues: ['ambiguous_sign'],
          rowNumber: 2,
        },
      ],
    };
    digest = '8'.repeat(64);
    format = 'pdf';
    try {
      const request = { ...command(accountId), fileName: 'extrato.pdf' };
      const batch = await useCase().execute(request);
      expect(batch.toSnapshot()).toMatchObject({
        document,
        format: 'pdf',
        totals: { invalid: 1, rows: 2, valid: 1 },
      });
      const details = await new GetOwnedImportBatchUseCase(
        repository(),
      ).execute({ actorId: ownerId, batchId: batch.id });
      expect(details.batch.toSnapshot()).toEqual(batch.toSnapshot());
      expect(details.rows.rows).toMatchObject([
        { extraction, kind: 'expense' },
        {
          errors: [stagedRowError('ambiguous_sign')],
          extraction: { confidence: 'low', page: 1 },
          kind: null,
        },
      ]);
      expect((await useCase().execute(request)).toSnapshot()).toEqual(
        batch.toSnapshot(),
      );
      // The database refuses a half position and pages on another format.
      await expect(
        prisma().importStagedRow.updateMany({
          data: { sourcePage: null },
          where: { batchId: batch.id },
        }),
      ).rejects.toThrow();
      await expect(
        prisma().importBatch.update({
          data: { format: 'csv' },
          where: { id: batch.id },
        }),
      ).rejects.toThrow();
    } finally {
      format = 'csv';
    }
    expect(await transactionCount()).toBe(before);
  });

  it('restores row errors stored as bare codes before US-072', async () => {
    const accountId = await account();
    const batchId = await insertBatch(accountId, {
      discardedAt: null,
      rows: 1,
      status: 'confirmed',
      updatedAt: now,
    });
    await prisma().importStagedRow.updateMany({
      data: { validationErrors: ['invalid_amount', 'not_a_code'] },
      where: { batchId },
    });
    const page = await repository().listRowsForOwner(batchId, ownerId, {
      limit: 10,
      offset: 0,
    });
    expect(page.rows[0]?.errors).toEqual([
      stagedRowError('invalid_amount'),
      stagedRowError('invalid_row'),
    ]);
  });

  it('replays the same key without duplicating staging and rejects another file', async () => {
    const accountId = await account();
    parsed = { ok: true, rows: rows(4) };
    digest = '2'.repeat(64);
    const request = command(accountId);
    const first = await useCase().execute(request);
    const second = await useCase().execute(request);
    expect(second.id).toBe(first.id);
    expect(await prisma().importBatch.count({ where: { accountId } })).toBe(1);
    expect(
      await prisma().importStagedRow.count({ where: { batchId: first.id } }),
    ).toBe(4);
    digest = '3'.repeat(64);
    await expect(useCase().execute(request)).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it('stages the 10 000 row limit in one batch', async () => {
    const accountId = await account();
    parsed = { ok: true, rows: rows(10_000) };
    digest = '4'.repeat(64);
    const batch = await useCase().execute(command(accountId));
    expect(batch.toSnapshot().totals.rows).toBe(10_000);
    expect(
      await prisma().importStagedRow.count({ where: { batchId: batch.id } }),
    ).toBe(10_000);
  }, 120_000);

  it('records a failed batch without rows', async () => {
    const accountId = await account();
    parsed = { ok: false, reason: 'unrecognized_layout' };
    digest = '5'.repeat(64);
    const batch = await useCase().execute(command(accountId));
    expect(batch.toSnapshot()).toMatchObject({
      failureCode: 'unrecognized_layout',
      status: 'failed',
    });
    expect(
      await prisma().importStagedRow.count({ where: { batchId: batch.id } }),
    ).toBe(0);
  });

  it('keeps batches and rows owner-scoped', async () => {
    const accountId = await account();
    parsed = { ok: true, rows: rows(2) };
    digest = '6'.repeat(64);
    const batch = await useCase().execute(command(accountId));
    const store = repository();
    expect(await store.findByIdForOwner(batch.id, otherId)).toBeNull();
    expect(
      await store.listRowsForOwner(batch.id, otherId, { limit: 50, offset: 0 }),
    ).toEqual({ rows: [], totalCount: 0 });
    const list = await new ListOwnedImportBatchesUseCase(store).execute({
      actorId: otherId,
    });
    expect(list.totalCount).toBe(0);
    const own = await new ListOwnedImportBatchesUseCase(store).execute({
      actorId: ownerId,
      limit: 1,
    });
    expect(own.batches).toHaveLength(1);
    expect(own.totalCount).toBeGreaterThan(1);
  });

  it('rejects a batch for an account of another owner at the database', async () => {
    const foreign = await account(otherId);
    parsed = { ok: true, rows: rows(1) };
    digest = '7'.repeat(64);
    const bypass = new CreateImportBatchUseCase(
      repository(),
      {
        isCardAccount: () => Promise.resolve(false),
        activeAccountCurrency: () => Promise.resolve(brl),
      },
      { inspect: () => ({ format, ok: true }) },
      new StatementParserRegistry([
        { format: 'csv', parse: () => parsed },
        { format: 'ofx', parse: () => parsed },
      ]),
      { sha256Hex: () => digest },
      clock,
      { generate: (): string => randomUUID() },
    );
    await expect(bypass.execute(command(foreign))).rejects.toThrow();
    expect(
      await prisma().importBatch.count({ where: { accountId: foreign } }),
    ).toBe(0);
  });

  it('discards a batch, deletes its rows and keeps metadata', async () => {
    const accountId = await account();
    parsed = { ok: true, rows: rows(2) };
    digest = '8'.repeat(64);
    const batch = await useCase().execute(command(accountId));
    const discarded = await new DiscardOwnedImportBatchUseCase(
      repository(),
      clock,
    ).execute({ actorId: ownerId, batchId: batch.id });
    expect(discarded.status).toBe('discarded');
    expect(
      await prisma().importStagedRow.count({ where: { batchId: batch.id } }),
    ).toBe(0);
    expect(
      await prisma().importBatch.findUniqueOrThrow({ where: { id: batch.id } }),
    ).toMatchObject({ status: 'discarded', totalRows: 2, version: 4 });
    expect(await repository().saveDiscarded(discarded, batch.version)).toBe(
      false,
    );
  });

  it('purges staging of unconfirmed batches older than seven days', async () => {
    const accountId = await account();
    parsed = { ok: true, rows: rows(2) };
    digest = '9'.repeat(64);
    now = new Date('2026-12-01T00:00:00.000Z');
    const stale = await useCase().execute(command(accountId));
    now = new Date('2026-12-08T10:00:00.000Z');
    digest = 'b'.repeat(64);
    const fresh = await useCase().execute(command(accountId));
    const longAgo = new Date('2026-11-01T00:00:00.000Z');
    const confirmed = await insertBatch(accountId, {
      discardedAt: null,
      rows: 2,
      status: 'confirmed',
      updatedAt: longAgo,
    });
    const discarded = await insertBatch(accountId, {
      discardedAt: longAgo,
      rows: 1,
      status: 'discarded',
      updatedAt: longAgo,
    });
    const result = await new PurgeAbandonedImportStagingUseCase(
      repository(),
      clock,
    ).execute();
    expect(result).toMatchObject({ purged: 1, skipped: 0 });
    for (const [id, status, rowCount] of [
      [confirmed, 'confirmed', 2],
      [discarded, 'discarded', 1],
    ] as const) {
      expect(
        await prisma().importBatch.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ status, updatedAt: longAgo, version: 7 });
      expect(
        await prisma().importStagedRow.count({ where: { batchId: id } }),
      ).toBe(rowCount);
    }
    expect(
      await prisma().importBatch.findUniqueOrThrow({ where: { id: stale.id } }),
    ).toMatchObject({ status: 'discarded' });
    expect(
      await prisma().importStagedRow.count({ where: { batchId: stale.id } }),
    ).toBe(0);
    expect(
      await prisma().importStagedRow.count({ where: { batchId: fresh.id } }),
    ).toBe(2);
  });
});

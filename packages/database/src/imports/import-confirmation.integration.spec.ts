import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ConfirmImportBatchUseCase,
  CreateImportBatchUseCase,
  EditImportStagedRowUseCase,
  GetOwnedImportBatchUseCase,
  ImportBatchConflictError,
  ImportBatchNotStagedError,
  SetImportStagedRowExclusionUseCase,
  StatementParserRegistry,
  type ImportBatchRepository,
} from '@seshat/application';
import {
  Currency,
  type ImportBatch,
  type RawStatementRow,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaImportBatchRepository } from './prisma-import-batch-repository.js';

const ownerId = '44444444-4444-4444-8444-444444444444';
const brl = Currency.create('BRL', 2);

describe('import preview and confirmation in PostgreSQL (US-074, INV-030, INV-032)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let now = new Date('2026-12-08T10:00:00.000Z');
  let parsedRows: readonly RawStatementRow[] = [];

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
  const identifiers = { generate: (): string => randomUUID() };
  const accounts = {
    isCardAccount: () => Promise.resolve(false),
    activeAccountCurrency: (owner: string): Promise<Currency | null> =>
      Promise.resolve(owner === ownerId ? brl : null),
  };
  const calendar = {
    timeZoneOf: (): Promise<string> => Promise.resolve('America/Sao_Paulo'),
  };
  const confirm = (
    batches: ImportBatchRepository = repository(),
  ): ConfirmImportBatchUseCase =>
    new ConfirmImportBatchUseCase(
      batches,
      accounts,
      calendar,
      clock,
      identifiers,
    );

  async function account(): Promise<string> {
    const id = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, updated_at) VALUES (${id}::uuid, ${ownerId}::uuid, 'Synthetic', 'checking-account', 10000, 'BRL', 2, ${now})`;
    return id;
  }

  /** Initial balance plus active entries, as the balance readers do. */
  async function balance(accountId: string): Promise<string> {
    const [row] = await prisma().$queryRaw<{ balance: string }[]>`
      SELECT (a.initial_balance_minor_units + COALESCE(sum(
        CASE WHEN t.kind = 'income' THEN t.amount_minor_units
          ELSE -t.amount_minor_units END)
        FILTER (WHERE t.lifecycle = 'active'), 0))::text AS balance
      FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id
      WHERE a.id = ${accountId}::uuid
      GROUP BY a.initial_balance_minor_units`;
    return row?.balance ?? 'missing';
  }

  function rows(count: number): RawStatementRow[] {
    return Array.from({ length: count }, (_, index) => ({
      amount: index % 2 === 0 ? '-12.34' : '1000',
      counterpartyName: index === 0 ? 'Synthetic payee' : null,
      date: index === 1 ? '2026-02-30' : '2026-11-30',
      description: `Synthetic row ${String(index + 1)}`,
      externalId: `ext-${String(index + 1)}`,
      rowNumber: index + 1,
    }));
  }

  async function stage(
    accountId: string,
    staged: readonly RawStatementRow[],
  ): Promise<ImportBatch> {
    parsedRows = staged;
    return new CreateImportBatchUseCase(
      repository(),
      accounts,
      { inspect: () => ({ format: 'csv', ok: true }) },
      new StatementParserRegistry([
        { format: 'csv', parse: () => ({ ok: true, rows: parsedRows }) },
      ]),
      { sha256Hex: () => randomUUID().replaceAll('-', '').repeat(2) },
      clock,
      identifiers,
    ).execute({
      accountId,
      actorId: ownerId,
      bytes: new Uint8Array([1]),
      fileName: 'extrato.csv',
      idempotencyKey: randomUUID(),
    });
  }

  async function rowIdOf(batchId: string, rowNumber: number): Promise<string> {
    const row = await prisma().importStagedRow.findFirstOrThrow({
      where: { batchId, rowNumber },
    });
    return row.id;
  }

  async function fixRow2(batch: ImportBatch): Promise<number> {
    const review = await new EditImportStagedRowUseCase(
      repository(),
      clock,
    ).execute({
      actorId: ownerId,
      amount: '1000.00',
      batchId: batch.id,
      counterpartyName: null,
      description: 'Synthetic row 2 fixed',
      kind: 'income',
      occurredOn: '2026-02-28',
      rowId: await rowIdOf(batch.id, 2),
      version: batch.version,
    });
    return review.batch.version;
  }

  it('edits and excludes rows without touching transactions or balances', async () => {
    const accountId = await account();
    const batch = await stage(accountId, rows(3));
    const balanceBefore = await balance(accountId);
    const transactionsBefore = await prisma().transaction.count();

    const version = await fixRow2(batch);
    const stored = await prisma().importStagedRow.findFirstOrThrow({
      where: { batchId: batch.id, rowNumber: 2 },
    });
    // The staged values stay; the edited columns hold the effective ones.
    expect(stored.occurredOn).toBeNull();
    expect(stored.editedOccurredOn?.toISOString()).toBe(
      '2026-02-28T00:00:00.000Z',
    );
    expect(stored.editedDescription).toBe('Synthetic row 2 fixed');
    expect(stored.validationErrors).toEqual([]);

    const excluded = await new SetImportStagedRowExclusionUseCase(
      repository(),
      clock,
    ).execute({
      actorId: ownerId,
      batchId: batch.id,
      excluded: true,
      rowId: await rowIdOf(batch.id, 3),
      version,
    });
    expect(excluded.summary).toEqual({
      effects: [
        {
          accountId,
          currency: { code: 'BRL', minorUnitScale: 2 },
          expense: '12.34',
          income: '1000.00',
          net: '987.66',
        },
      ],
      duplicates: { exact: 0, keptExisting: 0, suspected: 0, undecided: 0 },
      excluded: 1,
      invalid: 0,
      rows: 3,
      valid: 2,
    });
    const details = await new GetOwnedImportBatchUseCase(repository()).execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(details.batch.toSnapshot()).toMatchObject({
      status: 'preview',
      totals: { invalid: 0, rows: 3, valid: 3 },
      version: version + 1,
    });
    expect(details.rows.rows[1]).toMatchObject({
      description: 'Synthetic row 2 fixed',
      editedAt: now,
      errors: [],
      excluded: false,
      occurredOn: '2026-02-28',
    });
    expect(details.summary).toEqual(excluded.summary);

    // A stale version changes nothing.
    expect(
      await repository().saveReviewedRow(
        details.batch,
        version,
        details.rows.rows[0] ?? excluded.row,
      ),
    ).toBe(false);
    expect(await prisma().transaction.count()).toBe(transactionsBefore);
    expect(await balance(accountId)).toBe(balanceBefore);
  });

  it('confirms the included valid rows with the batch link, audit and once only', async () => {
    const accountId = await account();
    const batch = await stage(accountId, rows(3));
    const version = await fixRow2(batch);
    const review = await new SetImportStagedRowExclusionUseCase(
      repository(),
      clock,
    ).execute({
      actorId: ownerId,
      batchId: batch.id,
      excluded: true,
      rowId: await rowIdOf(batch.id, 3),
      version,
    });
    const balanceBefore = await balance(accountId);
    const command = {
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version: review.batch.version,
    };
    const result = await confirm().execute(command);
    expect(result.importedCount).toBe(2);
    expect(result.batch.toSnapshot()).toMatchObject({
      confirmedAt: now,
      status: 'confirmed',
    });

    const created = await prisma().transaction.findMany({
      orderBy: { occurredAt: 'asc' },
      where: { importBatchId: batch.id },
    });
    expect(
      created.map((entry) => ({
        amount: entry.amountMinorUnits.toFixed(0),
        counterpartyName: entry.counterpartyName,
        description: entry.description,
        externalId: entry.externalId,
        kind: entry.kind,
        occurredAt: entry.occurredAt.toISOString(),
        timeZone: entry.timeZone,
      })),
    ).toEqual([
      {
        amount: '100000',
        counterpartyName: null,
        description: 'Synthetic row 2 fixed',
        externalId: 'ext-2',
        kind: 'income',
        occurredAt: '2026-02-28T03:00:00.000Z',
        timeZone: 'America/Sao_Paulo',
      },
      {
        amount: '1234',
        counterpartyName: 'Synthetic payee',
        description: 'Synthetic row 1',
        externalId: 'ext-1',
        kind: 'expense',
        occurredAt: '2026-11-30T03:00:00.000Z',
        timeZone: 'America/Sao_Paulo',
      },
    ]);
    expect(await balance(accountId)).toBe(
      (BigInt(balanceBefore) + 100000n - 1234n).toString(),
    );
    const audit = await prisma().financialAuditEvent.findMany({
      orderBy: { ownerSequence: 'asc' },
      where: {
        resourceId: { in: [...created.map(({ id }) => id), batch.id] },
      },
    });
    expect(
      audit.map(({ action, resourceType }) => [action, resourceType]),
    ).toEqual([
      ['created', 'transaction'],
      ['created', 'transaction'],
      ['updated', 'import_batch'],
    ]);
    const [chain] = await prisma().$queryRaw<
      { first_invalid_sequence: bigint | null }[]
    >`SELECT * FROM verify_financial_audit_chain(${ownerId}::uuid)`;
    expect(chain?.first_invalid_sequence).toBeNull();

    // A retry with the same key returns the original result.
    now = new Date(now.getTime() + 60_000);
    const replay = await confirm().execute(command);
    expect(replay.importedCount).toBe(2);
    expect(replay.batch.toSnapshot()).toEqual(result.batch.toSnapshot());
    // Another key after the confirmation creates nothing.
    await expect(
      confirm().execute({ ...command, idempotencyKey: randomUUID() }),
    ).rejects.toBeInstanceOf(ImportBatchNotStagedError);
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(2);
    // INV-032: the link cannot point at a missing batch, and the batch
    // cannot be deleted while entries reference it.
    await expect(
      prisma().importBatch.delete({ where: { id: batch.id } }),
    ).rejects.toThrow();
  });

  it('writes nothing when the confirmation fails midway', async () => {
    const accountId = await account();
    const batch = await stage(accountId, rows(4));
    const version = await fixRow2(batch);
    const balanceBefore = await balance(accountId);
    const auditBefore = await prisma().financialAuditEvent.count();
    const real = repository();
    const failing: ImportBatchRepository = Object.assign(
      Object.create(real) as PrismaImportBatchRepository,
      {
        confirmImportAtomically: (
          ...args: Parameters<ImportBatchRepository['confirmImportAtomically']>
        ): Promise<string> =>
          real.confirmImportAtomically(args[0], args[1], () => {
            throw new Error('Synthetic failure after the inserts.');
          }),
      },
    );
    const command = {
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version,
    };
    await expect(confirm(failing).execute(command)).rejects.toThrow(
      'Synthetic failure after the inserts.',
    );
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(0);
    expect(await prisma().financialAuditEvent.count()).toBe(auditBefore);
    expect(
      await prisma().idempotencyRecord.count({
        where: { key: command.idempotencyKey },
      }),
    ).toBe(0);
    expect(
      await prisma().importBatch.findUniqueOrThrow({ where: { id: batch.id } }),
    ).toMatchObject({ confirmedAt: null, status: 'preview', version });
    expect(await balance(accountId)).toBe(balanceBefore);

    // The same key then succeeds.
    expect((await confirm().execute(command)).importedCount).toBe(4);
  });

  it('records entries once when two confirmations race', async () => {
    const accountId = await account();
    const batch = await stage(accountId, rows(6));
    const version = await fixRow2(batch);
    const results = await Promise.allSettled(
      [randomUUID(), randomUUID()].map((idempotencyKey) =>
        confirm().execute({
          actorId: ownerId,
          batchId: batch.id,
          idempotencyKey,
          version,
        }),
      ),
    );
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected.map((result): unknown => result.reason)).toSatisfy(
      (reasons: unknown[]) =>
        reasons.every(
          (reason) =>
            reason instanceof ImportBatchConflictError ||
            reason instanceof ImportBatchNotStagedError,
        ),
    );
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(6);
  });

  it('confirms the 10 000 row limit in one transaction', async () => {
    const accountId = await account();
    const many = Array.from({ length: 10_000 }, (_, index) => ({
      amount: '-1.00',
      date: '2026-11-30',
      description: `Synthetic bulk ${String(index + 1)}`,
      rowNumber: index + 1,
    }));
    const batch = await stage(accountId, many);
    const result = await confirm().execute({
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version: batch.version,
    });
    expect(result.importedCount).toBe(10_000);
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(10_000);
    const [chain] = await prisma().$queryRaw<
      { first_invalid_sequence: bigint | null }[]
    >`SELECT * FROM verify_financial_audit_chain(${ownerId}::uuid)`;
    expect(chain?.first_invalid_sequence).toBeNull();
  }, 180_000);
});

import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ConfirmImportBatchUseCase,
  CreateImportBatchUseCase,
  DecideImportDuplicateUseCase,
  GetOwnedImportBatchUseCase,
  ImportConfirmationRefusedError,
  SetImportStagedRowExclusionUseCase,
  StatementParserRegistry,
} from '@seshat/application';
import {
  Currency,
  type ImportBatch,
  type ImportDuplicateDecision,
  type RawStatementRow,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaImportBatchRepository } from './prisma-import-batch-repository.js';

const ownerId = '55555555-5555-4555-8555-555555555555';
const otherOwner = '66666666-6666-4666-8666-666666666666';
const brl = Currency.create('BRL', 2);

describe('assisted duplicate detection in PostgreSQL (US-075, INV-031, INV-032)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  const now = new Date('2026-12-08T10:00:00.000Z');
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

  async function account(owner = ownerId): Promise<string> {
    const id = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, updated_at) VALUES (${id}::uuid, ${owner}::uuid, 'Synthetic', 'checking-account', 0, 'BRL', 2, ${now})`;
    return id;
  }

  /** A manual entry recorded at noon São Paulo time. */
  async function entry(
    owner: string,
    accountId: string,
    values: Readonly<{
      amountMinorUnits: string;
      description: string;
      occurredOn: string;
      externalId?: string;
    }>,
  ): Promise<string> {
    const id = randomUUID();
    const occurredAt = new Date(`${values.occurredOn}T15:00:00.000Z`);
    await prisma()
      .$executeRaw`INSERT INTO transactions (id, owner_id, account_id, kind, amount_minor_units, currency_code, currency_minor_unit_scale, description, occurred_at, updated_at, external_id) VALUES (${id}::uuid, ${owner}::uuid, ${accountId}::uuid, 'expense', ${values.amountMinorUnits}::numeric, 'BRL', 2, ${values.description}, ${occurredAt}, ${now}, ${values.externalId ?? null})`;
    return id;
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

  async function stagedRow(
    batchId: string,
    rowNumber: number,
  ): Promise<
    Awaited<ReturnType<PrismaClient['importStagedRow']['findFirstOrThrow']>>
  > {
    return prisma().importStagedRow.findFirstOrThrow({
      where: { batchId, rowNumber },
    });
  }

  async function currentVersion(batchId: string): Promise<number> {
    return (
      await prisma().importBatch.findFirstOrThrow({ where: { id: batchId } })
    ).version;
  }

  async function decide(
    batchId: string,
    rowNumber: number,
    decision: ImportDuplicateDecision,
  ): Promise<void> {
    await new DecideImportDuplicateUseCase(repository(), clock).execute({
      actorId: ownerId,
      batchId,
      decision,
      rowId: (await stagedRow(batchId, rowNumber)).id,
      version: await currentVersion(batchId),
    });
  }

  async function confirm(
    batchId: string,
    idempotencyKey: string = randomUUID(),
    version?: number,
  ): Promise<{
    importedCount: number;
    skippedCount: number;
  }> {
    return new ConfirmImportBatchUseCase(
      repository(),
      accounts,
      calendar,
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      batchId,
      idempotencyKey,
      version: version ?? (await currentVersion(batchId)),
    });
  }

  const fileRows: readonly RawStatementRow[] = [
    {
      amount: '-82.35',
      date: '2026-11-30',
      description: 'Synthetic market',
      externalId: 'FIT-1',
      rowNumber: 1,
    },
    {
      amount: '-12.00',
      date: '2026-11-29',
      description: '  PADARIA  sintética ',
      rowNumber: 2,
    },
    {
      amount: '-40.00',
      date: '2026-11-28',
      description: 'Synthetic pharmacy',
      rowNumber: 3,
    },
  ];

  it('stores exact and suspected evidence for the owner and account only', async () => {
    const accountId = await account();
    const otherAccount = await account(otherOwner);
    const exact = await entry(ownerId, accountId, {
      amountMinorUnits: '9999',
      description: 'Other text',
      externalId: 'FIT-1',
      occurredOn: '2026-11-01',
    });
    const suspected = await entry(ownerId, accountId, {
      amountMinorUnits: '1200',
      description: 'Padaria Sintetica',
      occurredOn: '2026-11-29',
    });
    // Same values in another owner's account: never a candidate.
    await entry(otherOwner, otherAccount, {
      amountMinorUnits: '4000',
      description: 'Synthetic pharmacy',
      externalId: 'FIT-1',
      occurredOn: '2026-11-28',
    });
    const batch = await stage(accountId, fileRows);

    const first = await stagedRow(batch.id, 1);
    expect(first.duplicateStatus).toBe('exact');
    expect(first.duplicateCandidateTransactionId).toBe(exact);
    expect(first.duplicateEvidence).toMatchObject({
      candidate: {
        amount: '99.99',
        currencyCode: 'BRL',
        description: 'Other text',
        id: exact,
        kind: 'transaction',
        occurredOn: '2026-11-01',
        version: 1,
      },
      matchedFields: ['externalId', 'kind', 'currency'],
      ruleVersion: 1,
    });
    const second = await stagedRow(batch.id, 2);
    expect(second.duplicateStatus).toBe('suspected');
    expect(second.duplicateCandidateTransactionId).toBe(suspected);
    expect((await stagedRow(batch.id, 3)).duplicateStatus).toBeNull();

    const details = await new GetOwnedImportBatchUseCase(repository()).execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(details.summary.duplicates).toEqual({
      exact: 1,
      keptExisting: 0,
      suspected: 1,
      undecided: 2,
    });
    await expect(confirm(batch.id)).rejects.toMatchObject({
      reason: 'undecided_duplicates',
    });
  });

  it('flags duplicates inside the same file', async () => {
    const accountId = await account();
    const batch = await stage(accountId, [
      ...fileRows,
      { ...fileRows[2], externalId: null, rowNumber: 4 } as RawStatementRow,
    ]);
    const fourth = await stagedRow(batch.id, 4);
    expect(fourth.duplicateStatus).toBe('suspected');
    expect(fourth.duplicateCandidateTransactionId).toBeNull();
    expect(fourth.duplicateEvidence).toMatchObject({
      candidate: { kind: 'staged_row', rowNumber: 3 },
    });
  });

  it('keeps both with the batch link, skips keep_existing and never deletes its staging row', async () => {
    const accountId = await account();
    const existing = await entry(ownerId, accountId, {
      amountMinorUnits: '8235',
      description: 'Synthetic market',
      externalId: 'FIT-1',
      occurredOn: '2026-11-30',
    });
    await entry(ownerId, accountId, {
      amountMinorUnits: '1200',
      description: 'padaria sintetica',
      occurredOn: '2026-11-29',
    });
    const batch = await stage(accountId, fileRows);
    await decide(batch.id, 1, 'keep_both');
    await decide(batch.id, 2, 'keep_existing');
    const decided = await stagedRow(batch.id, 2);
    expect(decided.duplicateDecision).toBe('keep_existing');
    expect(decided.duplicateDecidedBy).toBe(ownerId);
    expect(decided.duplicateDecidedAt?.toISOString()).toBe(now.toISOString());

    expect(await confirm(batch.id)).toMatchObject({
      importedCount: 2,
      skippedCount: 1,
    });
    const linked = await prisma().transaction.findMany({
      orderBy: { description: 'asc' },
      where: { importBatchId: batch.id },
    });
    expect(
      linked.map(({ description, externalId }) => ({
        description,
        externalId,
      })),
    ).toEqual([
      { description: 'Synthetic market', externalId: 'FIT-1' },
      { description: 'Synthetic pharmacy', externalId: null },
    ]);
    const original = await prisma().transaction.findUniqueOrThrow({
      where: { id: existing },
    });
    expect(original).toMatchObject({ importBatchId: null, version: 1 });
    expect(
      await prisma().importStagedRow.count({ where: { batchId: batch.id } }),
    ).toBe(3);
    expect((await stagedRow(batch.id, 1)).duplicateEvidence).toMatchObject({
      candidate: { id: existing },
    });
  });

  it('refuses and writes nothing when a compared entry changed after the review', async () => {
    const accountId = await account();
    const existing = await entry(ownerId, accountId, {
      amountMinorUnits: '1200',
      description: 'Padaria sintética',
      occurredOn: '2026-11-29',
    });
    const batch = await stage(accountId, fileRows.slice(1));
    await decide(batch.id, 2, 'keep_both');
    const reviewed = await currentVersion(batch.id);
    const transactionsBefore = await prisma().transaction.count();
    await prisma()
      .$executeRaw`UPDATE transactions SET version = 2, updated_at = ${new Date('2026-12-08T10:30:00.000Z')} WHERE id = ${existing}::uuid`;

    const refusal = await confirm(batch.id).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ImportConfirmationRefusedError);
    expect(refusal).toMatchObject({
      reason: 'duplicates_changed',
      rowNumbers: [2],
    });
    expect(await prisma().transaction.count()).toBe(transactionsBefore);
    const stored = await prisma().importBatch.findFirstOrThrow({
      where: { id: batch.id },
    });
    expect(stored).toMatchObject({
      confirmedAt: null,
      status: 'preview',
      version: reviewed + 1,
    });
    const row = await stagedRow(batch.id, 2);
    expect(row.duplicateDecision).toBeNull();
    expect(row.duplicateDecidedBy).toBeNull();
    expect(row.duplicateEvidence).toMatchObject({
      candidate: { id: existing, version: 2 },
    });
    expect(
      await prisma().financialAuditEvent.count({
        where: { resourceId: batch.id },
      }),
    ).toBe(0);

    await decide(batch.id, 2, 'keep_both');
    expect(await confirm(batch.id)).toMatchObject({ importedCount: 2 });
  });

  it('refuses when a new candidate appeared after staging', async () => {
    const accountId = await account();
    const batch = await stage(accountId, fileRows.slice(2));
    await entry(ownerId, accountId, {
      amountMinorUnits: '4000',
      description: 'SYNTHETIC pharmacy',
      occurredOn: '2026-11-28',
    });
    await expect(confirm(batch.id)).rejects.toMatchObject({
      reason: 'duplicates_changed',
      rowNumbers: [3],
    });
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(0);
    expect((await stagedRow(batch.id, 3)).duplicateStatus).toBe('suspected');
  });

  it('reuses the key after a duplicates_changed refusal and replays the skipped count', async () => {
    const accountId = await account();
    const existing = await entry(ownerId, accountId, {
      amountMinorUnits: '1200',
      description: 'Padaria sintética',
      occurredOn: '2026-11-29',
    });
    const batch = await stage(accountId, fileRows.slice(1));
    await decide(batch.id, 2, 'keep_existing');
    await prisma()
      .$executeRaw`UPDATE transactions SET version = 2, updated_at = ${new Date('2026-12-08T10:30:00.000Z')} WHERE id = ${existing}::uuid`;
    const key = randomUUID();
    await expect(confirm(batch.id, key)).rejects.toMatchObject({
      reason: 'duplicates_changed',
    });
    await decide(batch.id, 2, 'keep_existing');
    const reviewed = await currentVersion(batch.id);
    expect(await confirm(batch.id, key, reviewed)).toMatchObject({
      importedCount: 1,
      skippedCount: 1,
    });
    expect(await confirm(batch.id, key, reviewed)).toMatchObject({
      importedCount: 1,
      skippedCount: 1,
    });
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(1);
  });

  it('keeps the later copy when the earlier copy is excluded', async () => {
    const accountId = await account();
    const pharmacy = fileRows[2];
    if (pharmacy === undefined) throw new Error('Row missing.');
    const batch = await stage(accountId, [
      pharmacy,
      { ...pharmacy, rowNumber: 4 },
    ]);
    await decide(batch.id, 4, 'keep_existing');
    await new SetImportStagedRowExclusionUseCase(repository(), clock).execute({
      actorId: ownerId,
      batchId: batch.id,
      excluded: true,
      rowId: (await stagedRow(batch.id, 3)).id,
      version: await currentVersion(batch.id),
    });
    const later = await stagedRow(batch.id, 4);
    expect(later.duplicateStatus).toBeNull();
    expect(later.duplicateDecision).toBeNull();
    expect(await confirm(batch.id)).toMatchObject({
      importedCount: 1,
      skippedCount: 0,
    });
  });
});

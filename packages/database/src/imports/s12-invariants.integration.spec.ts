import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ChangeOwnedTransactionLifecycleUseCase,
  ConfirmImportBatchUseCase,
  CreateImportBatchUseCase,
  CreateImportMappingTemplateUseCase,
  DecideImportDuplicateUseCase,
  DiscardOwnedImportBatchUseCase,
  EditImportStagedRowUseCase,
  GetOwnedAccountBalanceUseCase,
  GetOwnedImportBatchUseCase,
  GetWealthSeriesUseCase,
  IdempotencyConflictError,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  ImportBatchNotStagedError,
  ImportConfirmationRefusedError,
  ImportMappingTemplateNotFoundError,
  ImportStagedRowNotFoundError,
  SetImportStagedRowExclusionUseCase,
  StatementParserRegistry,
  TrashEliminator,
  UpdateOwnedTransactionUseCase,
  type ImportBatchRepository,
} from '@seshat/application';
import {
  Currency,
  parseImportMapping,
  type ImportBatch,
  type ImportDuplicateDecision,
  type RawStatementRow,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaTransferRepository } from '../transfers/prisma-transfer-repository.js';
import { PrismaTrashEliminationRepository } from '../trash/prisma-trash-elimination-repository.js';
import { PrismaWealthSeriesReader } from '../wealth/prisma-wealth-series-reader.js';
import { PrismaImportBatchRepository } from './prisma-import-batch-repository.js';
import { PrismaImportMappingTemplateRepository } from './prisma-import-mapping-template-repository.js';

const ownerId = '77777777-7777-4777-8777-777777777777';
const otherOwner = '88888888-8888-4888-8888-888888888888';
const brl = Currency.create('BRL', 2);

/**
 * US-076 (SESHAT-92): the Sprint 12 import invariants proven against
 * PostgreSQL with the real repositories and use cases. Each test names the
 * invariant and rule it proves and says how it would fail.
 */
describe('S12 import invariants in PostgreSQL (US-076, INV-030, INV-031, INV-032)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let now = new Date('2026-12-09T10:00:00.000Z');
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

  /** Moves the clock forward so every write gets a later instant. */
  function tick(): Date {
    now = new Date(now.getTime() + 60_000);
    return now;
  }

  const clock = { now: (): Date => now };
  const identifiers = { generate: (): string => randomUUID() };
  const batches = (): PrismaImportBatchRepository =>
    new PrismaImportBatchRepository(prisma());
  const transactions = (): PrismaTransactionRepository =>
    new PrismaTransactionRepository(prisma());
  const accountsDirectory = {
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
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, created_at, updated_at) VALUES (${id}::uuid, ${owner}::uuid, 'Synthetic', 'checking-account', 100000, 'BRL', 2, ${new Date('2026-01-01T00:00:00.000Z')}, ${now})`;
    return id;
  }

  /** A manual expense recorded at noon São Paulo time. */
  async function manualExpense(
    accountId: string,
    values: Readonly<{
      amountMinorUnits: string;
      description: string;
      occurredOn: string;
      externalId?: string;
    }>,
    owner = ownerId,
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
      batches(),
      accountsDirectory,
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

  async function rowId(batchId: string, rowNumber: number): Promise<string> {
    return (
      await prisma().importStagedRow.findFirstOrThrow({
        where: { batchId, rowNumber },
      })
    ).id;
  }

  async function versionOf(batchId: string): Promise<number> {
    return (
      await prisma().importBatch.findUniqueOrThrow({ where: { id: batchId } })
    ).version;
  }

  async function decide(
    batchId: string,
    rowNumber: number,
    decision: ImportDuplicateDecision,
    actorId = ownerId,
  ): Promise<void> {
    tick();
    await new DecideImportDuplicateUseCase(batches(), clock).execute({
      actorId,
      batchId,
      decision,
      rowId: await rowId(batchId, rowNumber),
      version: await versionOf(batchId),
    });
  }

  function confirmUseCase(
    repository: ImportBatchRepository = batches(),
  ): ConfirmImportBatchUseCase {
    return new ConfirmImportBatchUseCase(
      repository,
      accountsDirectory,
      calendar,
      clock,
      identifiers,
    );
  }

  /** The product balance of the account (GetOwnedAccountBalanceUseCase). */
  async function balance(accountId: string): Promise<string> {
    return (
      await new GetOwnedAccountBalanceUseCase(
        new PrismaAccountRepository(prisma()),
        transactions(),
      ).execute(accountId, ownerId)
    ).toDecimal();
  }

  /** Monthly book balance and net flow of the owner (net worth series). */
  async function netWorth(): Promise<readonly string[]> {
    const result = await new GetWealthSeriesUseCase(
      new PrismaWealthSeriesReader(prisma()),
    ).execute({
      actorId: ownerId,
      from: '2026-01-01',
      granularity: 'month',
      to: '2027-01-01',
    });
    return result.series.flatMap((series) =>
      series.points.map(
        (point) =>
          `${series.currency.code}:${point.key}:${point.balance.toDecimal()}:${point.net.toDecimal()}`,
      ),
    );
  }

  /** Everything a preview must never touch (INV-030). */
  async function ledger(accountId: string): Promise<unknown> {
    const entries = await prisma().transaction.findMany({
      orderBy: { id: 'asc' },
      select: {
        amountMinorUnits: true,
        id: true,
        lifecycle: true,
        updatedAt: true,
        version: true,
      },
      where: { ownerId },
    });
    return {
      audit: await prisma().financialAuditEvent.count({ where: { ownerId } }),
      balance: await balance(accountId),
      entries: entries.map((entry) => ({
        ...entry,
        amountMinorUnits: entry.amountMinorUnits.toFixed(0),
      })),
      netWorth: await netWorth(),
    };
  }

  const bakery: RawStatementRow = {
    amount: '-12.00',
    date: '2026-11-29',
    description: 'Padaria sintética',
    rowNumber: 1,
  };
  const pharmacy: RawStatementRow = {
    amount: '-40.00',
    date: '2026-02-30',
    description: 'Synthetic pharmacy',
    externalId: 'FIT-2',
    rowNumber: 2,
  };
  const salary: RawStatementRow = {
    amount: '2500.00',
    date: '2026-11-30',
    description: 'Synthetic salary',
    externalId: 'FIT-3',
    rowNumber: 3,
  };
  const fileRows: readonly RawStatementRow[] = [bakery, pharmacy, salary];

  // Fails if any staging, review, decision or discard path inserts or
  // updates a transaction, or changes the balance or net worth readers.
  it('INV-030 RN-038 RF-077 CA-015: preview, edits, exclusion, duplicate decisions and discard leave balance and net worth unchanged', async () => {
    const accountId = await account();
    await manualExpense(accountId, {
      amountMinorUnits: '1200',
      description: 'PADARIA sintetica',
      occurredOn: '2026-11-29',
    });
    const before = await ledger(accountId);
    expect(before).toMatchObject({ balance: '988.00' });

    const batch = await stage(accountId, fileRows);
    expect(await ledger(accountId)).toEqual(before);

    tick();
    const edited = await new EditImportStagedRowUseCase(
      batches(),
      clock,
    ).execute({
      actorId: ownerId,
      amount: '40.00',
      batchId: batch.id,
      counterpartyName: null,
      description: 'Synthetic pharmacy fixed',
      kind: 'expense',
      occurredOn: '2026-02-28',
      rowId: await rowId(batch.id, 2),
      version: batch.version,
    });
    // The predicted effect is shown, but nothing is effective yet.
    expect(edited.summary.effects).toEqual([
      {
        accountId,
        currency: { code: 'BRL', minorUnitScale: 2 },
        expense: '52.00',
        income: '2500.00',
        net: '2448.00',
      },
    ]);
    expect(await ledger(accountId)).toEqual(before);

    tick();
    await new SetImportStagedRowExclusionUseCase(batches(), clock).execute({
      actorId: ownerId,
      batchId: batch.id,
      excluded: true,
      rowId: await rowId(batch.id, 3),
      version: await versionOf(batch.id),
    });
    expect(await ledger(accountId)).toEqual(before);
    await decide(batch.id, 1, 'keep_both');
    expect(await ledger(accountId)).toEqual(before);
    await decide(batch.id, 1, 'keep_existing');
    expect(await ledger(accountId)).toEqual(before);

    const details = await new GetOwnedImportBatchUseCase(batches()).execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(details.batch.status).toBe('preview');
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(0);

    tick();
    await new DiscardOwnedImportBatchUseCase(batches(), clock).execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(await ledger(accountId)).toEqual(before);
  });

  // RN-044 / RF-079: the original file has no column to live in, so there is
  // nothing to download. Fails if a migration adds a bytea or file column.
  it('RN-044 RF-079: no import table can hold the original file bytes', async () => {
    const columns = await prisma().$queryRaw<
      { table_name: string; column_name: string; data_type: string }[]
    >`SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('import_batches', 'import_staged_rows', 'import_mapping_templates')`;
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.filter((column) => column.data_type === 'bytea')).toEqual(
      [],
    );
    expect(
      columns.filter((column) =>
        /content$|^raw|file_(bytes|data|path|url)|storage/u.test(
          column.column_name,
        ),
      ),
    ).toEqual([]);
  });

  // Fails if a suspicion is discarded or decided by the system: the
  // confirmation would pass, the staged row would lose its evidence or the
  // decision columns would be filled without the holder.
  it('INV-031 RN-039 RF-078: a suspicion blocks the confirmation until the holder decides and keeps its evidence', async () => {
    const accountId = await account();
    const exact = await manualExpense(accountId, {
      amountMinorUnits: '4000',
      description: 'Other text',
      externalId: 'FIT-2',
      occurredOn: '2026-11-01',
    });
    const suspected = await manualExpense(accountId, {
      amountMinorUnits: '1200',
      description: 'padaria  SINTETICA',
      occurredOn: '2026-11-29',
    });
    const batch = await stage(accountId, [
      bakery,
      { ...pharmacy, date: '2026-11-28' },
      salary,
    ]);
    const before = await ledger(accountId);
    const command = {
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version: batch.version,
    };

    const refusal = await confirmUseCase()
      .execute(command)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ImportConfirmationRefusedError);
    expect(refusal).toMatchObject({
      reason: 'undecided_duplicates',
      rowNumbers: [1, 2],
    });
    expect(await ledger(accountId)).toEqual(before);
    expect(
      await prisma().idempotencyRecord.count({
        where: { key: command.idempotencyKey },
      }),
    ).toBe(0);
    const stored = await prisma().importStagedRow.findMany({
      orderBy: { rowNumber: 'asc' },
      where: { batchId: batch.id },
    });
    expect(
      stored.map((row) => ({
        candidate: row.duplicateCandidateTransactionId,
        decidedBy: row.duplicateDecidedBy,
        decision: row.duplicateDecision,
        hasEvidence: row.duplicateEvidence !== null,
        status: row.duplicateStatus,
      })),
    ).toEqual([
      {
        candidate: suspected,
        decidedBy: null,
        decision: null,
        hasEvidence: true,
        status: 'suspected',
      },
      {
        candidate: exact,
        decidedBy: null,
        decision: null,
        hasEvidence: true,
        status: 'exact',
      },
      {
        candidate: null,
        decidedBy: null,
        decision: null,
        hasEvidence: false,
        status: null,
      },
    ]);

    // Editing another row re-runs the detection; it never decides for the
    // holder.
    tick();
    await new EditImportStagedRowUseCase(batches(), clock).execute({
      actorId: ownerId,
      amount: '2600.00',
      batchId: batch.id,
      counterpartyName: null,
      description: 'Synthetic salary',
      kind: 'income',
      occurredOn: '2026-11-30',
      rowId: await rowId(batch.id, 3),
      version: await versionOf(batch.id),
    });
    const afterEdit = await prisma().importStagedRow.findMany({
      where: { batchId: batch.id, duplicateStatus: { not: null } },
    });
    expect(afterEdit.map((row) => row.duplicateDecision)).toEqual([null, null]);

    // The database itself refuses a decision without a suspicion or without
    // its author.
    await expect(
      prisma()
        .$executeRaw`UPDATE import_staged_rows SET duplicate_decision = 'keep_existing', duplicate_decided_by = ${ownerId}::uuid, duplicate_decided_at = now() WHERE batch_id = ${batch.id}::uuid AND row_number = 3`,
    ).rejects.toThrow(/import_staged_rows_duplicate_decision_check/u);
    await expect(
      prisma()
        .$executeRaw`UPDATE import_staged_rows SET duplicate_decision = 'keep_existing' WHERE batch_id = ${batch.id}::uuid AND row_number = 1`,
    ).rejects.toThrow(/import_staged_rows_duplicate_decided_check/u);

    // One decision is not enough: every included suspicion needs one.
    await decide(batch.id, 1, 'keep_existing');
    await expect(
      confirmUseCase().execute({
        ...command,
        idempotencyKey: randomUUID(),
        version: await versionOf(batch.id),
      }),
    ).rejects.toMatchObject({
      reason: 'undecided_duplicates',
      rowNumbers: [2],
    });
    await decide(batch.id, 2, 'import_new');
    const result = await confirmUseCase().execute({
      ...command,
      idempotencyKey: randomUUID(),
      version: await versionOf(batch.id),
    });
    expect(result).toMatchObject({ importedCount: 2, skippedCount: 1 });
    // keep_existing keeps the staged row and its evidence; import_new never
    // replaces nor touches the compared entry (product boundary).
    expect(
      await prisma().importStagedRow.findFirstOrThrow({
        where: { batchId: batch.id, rowNumber: 1 },
      }),
    ).toMatchObject({
      duplicateCandidateTransactionId: suspected,
      duplicateDecidedBy: ownerId,
      duplicateDecision: 'keep_existing',
      duplicateStatus: 'suspected',
    });
    for (const id of [exact, suspected]) {
      expect(
        await prisma().transaction.findUniqueOrThrow({ where: { id } }),
      ).toMatchObject({ importBatchId: null, lifecycle: 'active', version: 1 });
    }
    // 1000.00 - 40.00 - 12.00 (manual) - 40.00 + 2600.00 (imported).
    expect(await balance(accountId)).toBe('3508.00');
  });

  // Fails if any write path (edit, archive, trash, restore, elimination)
  // clears or rewrites transactions.import_batch_id or external_id, or if the
  // batch can be deleted or discarded under its entries.
  it('INV-032 RN-040 RF-079: imported entries keep the batch link through edit, archive, trash, restore and elimination', async () => {
    const accountId = await account();
    const batch = await stage(accountId, [bakery, salary]);
    await confirmUseCase().execute({
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version: batch.version,
    });
    expect(await balance(accountId)).toBe('3488.00');
    const imported = await prisma().transaction.findFirstOrThrow({
      where: { externalId: 'FIT-3', importBatchId: batch.id },
    });
    const link = async (): Promise<unknown> => {
      const entry = await prisma().transaction.findUniqueOrThrow({
        where: { id: imported.id },
      });
      return {
        externalId: entry.externalId,
        importBatchId: entry.importBatchId,
      };
    };
    const linked = { externalId: 'FIT-3', importBatchId: batch.id };
    const repository = transactions();

    tick();
    const updated = await new UpdateOwnedTransactionUseCase(
      repository,
      repository,
      new PrismaAccountRepository(prisma()),
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      amount: '2400.00',
      description: 'Synthetic salary, corrected by hand',
      expectedVersion: imported.version,
      kind: 'income',
      occurredAt: imported.occurredAt,
      transactionId: imported.id,
    });
    expect(updated.toSnapshot()).toMatchObject({
      description: 'Synthetic salary, corrected by hand',
      version: imported.version + 1,
    });
    expect(await link()).toEqual(linked);
    expect(await balance(accountId)).toBe('3388.00');

    const lifecycle = new ChangeOwnedTransactionLifecycleUseCase(
      repository,
      repository,
      clock,
      identifiers,
    );
    const change = async (
      action: 'archive' | 'unarchive' | 'move-to-trash' | 'restore-from-trash',
    ): Promise<void> => {
      tick();
      await lifecycle.execute({
        action,
        actorId: ownerId,
        transactionId: imported.id,
      });
    };
    await change('archive');
    expect(await link()).toEqual(linked);
    await change('unarchive');
    expect(await link()).toEqual(linked);
    await change('move-to-trash');
    expect(await link()).toEqual(linked);
    expect(await balance(accountId)).toBe('988.00');
    await change('restore-from-trash');
    expect(await link()).toEqual(linked);
    expect(await balance(accountId)).toBe('3388.00');

    await change('move-to-trash');
    tick();
    await new TrashEliminator(
      repository,
      repository,
      new PrismaTransferRepository(prisma()),
      new PrismaTrashEliminationRepository(prisma()),
      clock,
      identifiers,
    ).eliminateTransaction(imported.id, ownerId, ownerId);
    const eliminated = await prisma().transaction.findUniqueOrThrow({
      where: { id: imported.id },
    });
    expect(eliminated.eliminatedAt).not.toBeNull();
    expect(await link()).toEqual(linked);
    expect(await balance(accountId)).toBe('988.00');

    // Every imported entry still points at the batch; the batch cannot be
    // deleted nor discarded under them.
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(2);
    await expect(
      prisma().importBatch.delete({ where: { id: batch.id } }),
    ).rejects.toThrow();
    await expect(
      new DiscardOwnedImportBatchUseCase(batches(), clock).execute({
        actorId: ownerId,
        batchId: batch.id,
      }),
    ).rejects.toThrow();
    expect(
      await prisma().importBatch.findUniqueOrThrow({ where: { id: batch.id } }),
    ).toMatchObject({ status: 'confirmed' });
    const [chain] = await prisma().$queryRaw<
      { first_invalid_sequence: bigint | null }[]
    >`SELECT * FROM verify_financial_audit_chain(${ownerId}::uuid)`;
    expect(chain?.first_invalid_sequence).toBeNull();
  });

  // Fails if a failed confirmation leaves entries, audit, an idempotency key
  // or a confirmed batch behind; if a retry records the rows twice; or if a
  // confirmation and a concurrent review both win.
  it('INV-030 RF-077: confirmation is atomic and idempotent under forced failure, retry and a concurrent review', async () => {
    const accountId = await account();
    await manualExpense(accountId, {
      amountMinorUnits: '1200',
      description: 'Padaria sintética',
      occurredOn: '2026-11-29',
    });
    const batch = await stage(accountId, [bakery, salary]);
    await decide(batch.id, 1, 'keep_both');
    const reviewed = await versionOf(batch.id);
    const before = await ledger(accountId);
    const command = {
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version: reviewed,
    };

    const real = batches();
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
    await expect(confirmUseCase(failing).execute(command)).rejects.toThrow(
      'Synthetic failure after the inserts.',
    );
    expect(await ledger(accountId)).toEqual(before);
    expect(
      await prisma().idempotencyRecord.count({
        where: { key: command.idempotencyKey },
      }),
    ).toBe(0);
    expect(
      await prisma().importBatch.findUniqueOrThrow({ where: { id: batch.id } }),
    ).toMatchObject({
      confirmedAt: null,
      status: 'preview',
      version: reviewed,
    });
    // The human decision survives the failed attempt.
    expect(
      (
        await prisma().importStagedRow.findFirstOrThrow({
          where: { batchId: batch.id, rowNumber: 1 },
        })
      ).duplicateDecision,
    ).toBe('keep_both');

    // Two retries of the same key at once, then a late one: recorded once.
    const retries = await Promise.allSettled([
      confirmUseCase().execute(command),
      confirmUseCase().execute(command),
    ]);
    expect(retries.some((result) => result.status === 'fulfilled')).toBe(true);
    // A parallel retry may only lose with "key in use" (ADR-035), never with
    // any other error.
    for (const result of retries) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(IdempotencyConflictError);
      }
    }
    const late = await confirmUseCase().execute(command);
    expect(late).toMatchObject({ importedCount: 2, skippedCount: 0 });
    expect(
      await prisma().transaction.count({ where: { importBatchId: batch.id } }),
    ).toBe(2);
    expect(await balance(accountId)).toBe('3476.00');

    // A confirmation racing a row edit: exactly one wins, never both.
    const other = await account();
    const racing = await stage(other, [
      salary,
      {
        ...salary,
        externalId: 'FIT-9',
        rowNumber: 2,
        amount: '10.00',
        description: 'Synthetic refund',
      },
    ]);
    // Read the row id first so both writes start together.
    const refundRowId = await rowId(racing.id, 2);
    const outcomes = await Promise.allSettled([
      confirmUseCase().execute({
        actorId: ownerId,
        batchId: racing.id,
        idempotencyKey: randomUUID(),
        version: racing.version,
      }),
      new EditImportStagedRowUseCase(batches(), clock).execute({
        actorId: ownerId,
        amount: '11.00',
        batchId: racing.id,
        counterpartyName: null,
        description: 'Synthetic refund',
        kind: 'income',
        occurredOn: '2026-11-30',
        rowId: refundRowId,
        version: racing.version,
      }),
    ]);
    const [confirmed, edited] = outcomes;
    expect(
      outcomes.filter((outcome) => outcome.status === 'fulfilled'),
    ).toHaveLength(1);
    const loser = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(
      loser?.status === 'rejected' &&
        (loser.reason instanceof ImportBatchConflictError ||
          loser.reason instanceof ImportBatchNotStagedError),
    ).toBe(true);
    const stored = await prisma().importBatch.findUniqueOrThrow({
      where: { id: racing.id },
    });
    const recorded = await prisma().transaction.findMany({
      where: { importBatchId: racing.id },
    });
    if (confirmed.status === 'fulfilled') {
      expect(stored.status).toBe('confirmed');
      expect(
        recorded.map((entry) => entry.amountMinorUnits.toFixed(0)).sort(),
      ).toEqual(['1000', '250000']);
    } else {
      expect(edited.status).toBe('fulfilled');
      expect(stored).toMatchObject({
        status: 'preview',
        version: racing.version + 1,
      });
      expect(recorded).toEqual([]);
    }
  });

  // Fails if any owner-scoped read or write leaks across owners: a foreign
  // batch, row or template would be read, revised, confirmed or discarded.
  it('RF-079 INV-030: another owner cannot read, review, decide, confirm or discard a batch, nor apply a foreign template', async () => {
    const accountId = await account();
    await manualExpense(accountId, {
      amountMinorUnits: '1200',
      description: 'Padaria sintética',
      occurredOn: '2026-11-29',
    });
    const batch = await stage(accountId, fileRows);
    const sibling = await stage(accountId, [salary]);
    const snapshot = async (): Promise<unknown> => ({
      batch: await prisma().importBatch.findUniqueOrThrow({
        where: { id: batch.id },
      }),
      rows: await prisma().importStagedRow.findMany({
        orderBy: { rowNumber: 'asc' },
        where: { batchId: batch.id },
      }),
      transactions: await prisma().transaction.count(),
    });
    const before = await snapshot();
    const target = {
      actorId: otherOwner,
      batchId: batch.id,
      rowId: await rowId(batch.id, 1),
      version: batch.version,
    };

    await expect(
      new GetOwnedImportBatchUseCase(batches()).execute({
        actorId: otherOwner,
        batchId: batch.id,
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      new EditImportStagedRowUseCase(batches(), clock).execute({
        ...target,
        amount: '1.00',
        counterpartyName: null,
        description: 'Taken over',
        kind: 'income',
        occurredOn: '2026-11-29',
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      new SetImportStagedRowExclusionUseCase(batches(), clock).execute({
        ...target,
        excluded: true,
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      new DecideImportDuplicateUseCase(batches(), clock).execute({
        ...target,
        decision: 'keep_both',
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      confirmUseCase().execute({
        actorId: otherOwner,
        batchId: batch.id,
        idempotencyKey: randomUUID(),
        version: batch.version,
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      new DiscardOwnedImportBatchUseCase(batches(), clock).execute({
        actorId: otherOwner,
        batchId: batch.id,
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    // A row of one batch addressed through another batch of the same owner.
    await expect(
      new DecideImportDuplicateUseCase(batches(), clock).execute({
        actorId: ownerId,
        batchId: sibling.id,
        decision: 'keep_both',
        rowId: target.rowId,
        version: sibling.version,
      }),
    ).rejects.toBeInstanceOf(ImportStagedRowNotFoundError);
    expect(await snapshot()).toEqual(before);

    // A template of another owner is never applied to an upload.
    const templates = new PrismaImportMappingTemplateRepository(prisma());
    const template = (
      await new CreateImportMappingTemplateUseCase(
        templates,
        clock,
        identifiers,
      ).execute({
        actorId: otherOwner,
        format: 'csv',
        mapping: parseImportMapping({
          columns: { amount: 2, date: 0, description: 1 },
          dateFormat: 'auto',
          decimalConvention: 'auto',
          headerRow: 1,
          version: 1,
        }),
        name: 'Foreign',
      })
    ).id;
    const batchesBefore = await prisma().importBatch.count();
    await expect(
      new CreateImportBatchUseCase(
        batches(),
        accountsDirectory,
        { inspect: () => ({ format: 'csv', ok: true }) },
        new StatementParserRegistry([
          { format: 'csv', parse: () => ({ ok: true, rows: fileRows }) },
        ]),
        { sha256Hex: () => 'a'.repeat(64) },
        clock,
        identifiers,
        templates,
      ).execute({
        accountId,
        actorId: ownerId,
        bytes: new Uint8Array([1]),
        fileName: 'extrato.csv',
        idempotencyKey: randomUUID(),
        templateId: template,
      }),
    ).rejects.toBeInstanceOf(ImportMappingTemplateNotFoundError);
    expect(await prisma().importBatch.count()).toBe(batchesBefore);
  });
});

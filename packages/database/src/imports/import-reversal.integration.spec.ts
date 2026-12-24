import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  BalanceAdjustmentBalanceConflictError,
  ChangeOwnedTransactionLifecycleUseCase,
  ConfirmImportBatchUseCase,
  ContributionSourceUnavailableError,
  CreateBalanceAdjustmentUseCase,
  CreateImportBatchUseCase,
  DecideImportDuplicateUseCase,
  DistributeContributionUseCase,
  GetImportReversalImpactUseCase,
  GetOwnedAccountBalanceUseCase,
  GetWealthSeriesUseCase,
  IdempotencyConflictError,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  ImportBatchNotReversibleError,
  ImportReversalBlockedError,
  ImportReversalConfirmationError,
  LinkedRefundConflictError,
  LinkedRefundUnavailableError,
  RecordLinkedRefundUseCase,
  ReverseImportBatchUseCase,
  StatementParserRegistry,
  TrashEliminator,
  UpdateOwnedTransactionUseCase,
  type ImportReversalImpact,
  type ImportReversalRepository,
  type ImportReversalResult,
} from '@seshat/application';
import {
  Currency,
  FinancialAuditEvent,
  type ImportBatch,
  type RawStatementRow,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import { PrismaBalanceAdjustmentRepository } from '../adjustments/prisma-balance-adjustment-repository.js';
import { insertFinancialAuditEvent } from '../audit/index.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { PrismaGoalContributionRepository } from '../goals/prisma-goal-contribution-repository.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaLinkedRefundRepository } from '../refunds/prisma-linked-refund-repository.js';
import { PrismaTransactionClassificationRepository } from '../transactions/prisma-transaction-classification-repository.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaTransactionTagRepository } from '../transactions/prisma-transaction-tag-repository.js';
import { PrismaTransferRepository } from '../transfers/prisma-transfer-repository.js';
import { PrismaTrashEliminationRepository } from '../trash/prisma-trash-elimination-repository.js';
import { PrismaWealthSeriesReader } from '../wealth/prisma-wealth-series-reader.js';
import { PrismaImportBatchRepository } from './prisma-import-batch-repository.js';
import { PrismaImportReversalRepository } from './prisma-import-reversal-repository.js';

const ownerId = '77777777-7777-4777-8777-777777777777';
const otherOwner = '88888888-8888-4888-8888-888888888888';
const brl = Currency.create('BRL', 2);

type Confirmed = Readonly<{
  accountId: string;
  batchId: string;
  version: number;
  /** Entries recorded by the confirmation. */
  confirmedCount: number;
  /** Entry id by staged row number. */
  entry: (rowNumber: number) => string;
}>;

/**
 * US-080 (SESHAT-96): the reversal of a confirmed import batch proven
 * against PostgreSQL with the real repositories and use cases (ADR-055).
 */
describe('Import batch reversal in PostgreSQL (US-080, INV-033, INV-034)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let now = new Date('2026-12-09T10:00:00.000Z');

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
  const reversals = (): PrismaImportReversalRepository =>
    new PrismaImportReversalRepository(prisma());
  const transactions = (): PrismaTransactionRepository =>
    new PrismaTransactionRepository(prisma());
  const accountsDirectory = {
    activeAccountCurrency: (): Promise<Currency> => Promise.resolve(brl),
  };

  async function account(): Promise<string> {
    const id = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, created_at, updated_at) VALUES (${id}::uuid, ${ownerId}::uuid, 'Synthetic', 'checking-account', 100000, 'BRL', 2, ${new Date('2026-01-01T00:00:00.000Z')}, ${now})`;
    return id;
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

  const statement: readonly RawStatementRow[] = [
    {
      amount: '-12.00',
      date: '2026-11-29',
      description: 'Synthetic bakery',
      rowNumber: 1,
    },
    {
      amount: '2500.00',
      date: '2026-11-30',
      description: 'Synthetic salary',
      externalId: 'FIT-3',
      rowNumber: 2,
    },
  ];

  async function stage(
    accountId: string,
    rows: readonly RawStatementRow[] = statement,
  ): Promise<ImportBatch> {
    tick();
    return new CreateImportBatchUseCase(
      batches(),
      accountsDirectory,
      { inspect: () => ({ format: 'csv', ok: true }) },
      new StatementParserRegistry([
        { format: 'csv', parse: () => ({ ok: true, rows }) },
      ]),
      // The same content every time: a reversed file can be imported again.
      { sha256Hex: () => 'a'.repeat(64) },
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

  /** A confirmed batch in the given account, or in a new one. */
  async function imported(
    options: Readonly<{
      accountId?: string;
      rows?: readonly RawStatementRow[];
    }> = {},
  ): Promise<Confirmed> {
    const accountId = options.accountId ?? (await account());
    const rows = options.rows ?? statement;
    const batch = await stage(accountId, rows);
    tick();
    const { batch: confirmed } = await new ConfirmImportBatchUseCase(
      batches(),
      accountsDirectory,
      { timeZoneOf: () => Promise.resolve('America/Sao_Paulo') },
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: randomUUID(),
      version: batch.version,
    });
    const entries = await prisma().transaction.findMany({
      where: { importBatchId: batch.id },
    });
    return {
      accountId,
      batchId: batch.id,
      confirmedCount: entries.length,
      entry: (rowNumber) => {
        const description = rows.find(
          (row) => row.rowNumber === rowNumber,
        )?.description;
        const found = entries.find(
          (entry) => entry.description === description,
        );
        if (found === undefined) throw new Error('Missing imported entry.');
        return found.id;
      },
      version: confirmed.version,
    };
  }

  const impact = (
    batch: Confirmed,
    actorId = ownerId,
  ): Promise<ImportReversalImpact> =>
    new GetImportReversalImpactUseCase(batches(), reversals()).execute({
      actorId,
      batchId: batch.batchId,
    });

  const reverse = (
    batch: Confirmed,
    change: Partial<{
      actorId: string;
      confirmedCount: number;
      idempotencyKey: string;
      version: number;
      repository: Pick<ImportReversalRepository, 'reverseAtomically'>;
      identifiers: Readonly<{ generate: () => string }>;
    }> = {},
  ): Promise<ImportReversalResult> => {
    tick();
    return new ReverseImportBatchUseCase(
      batches(),
      change.repository ?? reversals(),
      clock,
      change.identifiers ?? identifiers,
    ).execute({
      actorId: change.actorId ?? ownerId,
      batchId: batch.batchId,
      confirmedCount: change.confirmedCount ?? batch.confirmedCount,
      idempotencyKey: change.idempotencyKey ?? randomUUID(),
      version: change.version ?? batch.version,
    });
  };

  async function change(
    transactionId: string,
    action: 'archive' | 'move-to-trash' | 'restore-from-trash',
  ): Promise<void> {
    tick();
    const repository = transactions();
    await new ChangeOwnedTransactionLifecycleUseCase(
      repository,
      repository,
      clock,
      identifiers,
    ).execute({ action, actorId: ownerId, transactionId });
  }

  const refund = (
    batch: Confirmed,
    rowNumber = 1,
  ): ReturnType<RecordLinkedRefundUseCase['execute']> =>
    new RecordLinkedRefundUseCase(
      new PrismaLinkedRefundRepository(prisma()),
      clock,
      identifiers,
    ).execute({
      accountId: batch.accountId,
      actorId: ownerId,
      amount: '5.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Synthetic refund',
      expenseTransactionId: batch.entry(rowNumber),
      idempotencyKey: randomUUID(),
      occurredAt: now,
    });

  const adjust = (
    accountId: string,
    reportedBalance: string,
  ): ReturnType<CreateBalanceAdjustmentUseCase['execute']> =>
    new CreateBalanceAdjustmentUseCase(
      new PrismaAccountRepository(prisma()),
      transactions(),
      new PrismaBalanceAdjustmentRepository(prisma()),
      clock,
      identifiers,
    ).execute({
      accountId,
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      justification: 'Synthetic reconciliation',
      occurredAt: now,
      reportedBalance,
    });

  async function goal(): Promise<string> {
    const id = randomUUID();
    await prisma().goal.create({
      data: {
        createdAt: now,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        id,
        initialMinorUnits: '0',
        lifecycle: 'active',
        mode: 'free',
        name: 'Synthetic goal',
        ownerId,
        targetMinorUnits: '50000',
        updatedAt: now,
        version: 1,
      },
    });
    return id;
  }

  const contribute = (
    batch: Confirmed,
    lines: readonly Readonly<{ goalId: string; amount: string }>[],
    expectedVersion = 0,
  ): ReturnType<DistributeContributionUseCase['execute']> =>
    new DistributeContributionUseCase(
      new PrismaGoalContributionRepository(prisma()),
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      expectedVersion,
      idempotencyKey: randomUUID(),
      lines,
      sourceTransactionId: batch.entry(2),
    });

  /** The entries of these tests are in the default time zone. */
  const civilDate = (at: Date): string =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(
      at,
    );

  /** Everything a refused or failed reversal must leave as it was. */
  async function state(batch: Confirmed): Promise<unknown> {
    return {
      audit: await prisma().financialAuditEvent.count({ where: { ownerId } }),
      balance: await balance(batch.accountId),
      batch: await prisma().importBatch.findUniqueOrThrow({
        where: { id: batch.batchId },
      }),
      entries: (
        await prisma().transaction.findMany({
          orderBy: { id: 'asc' },
          where: { ownerId },
        })
      ).map((entry) => ({
        ...entry,
        amountMinorUnits: entry.amountMinorUnits.toFixed(0),
      })),
      keys: await prisma().idempotencyRecord.count({
        where: { operation: 'import-batch.reverse' },
      }),
      netWorth: await netWorth(),
    };
  }

  /** The reversal is refused by exactly these links and writes nothing. */
  async function expectBlocked(
    batch: Confirmed,
    dependencies: readonly Readonly<{
      kind: string;
      resourceId: string;
      transactionId: string | null;
    }>[],
  ): Promise<void> {
    const before = await state(batch);
    const view = await impact(batch);
    expect(view.reversible).toBe(false);
    expect(
      view.dependencies.items.map(({ entry, kind, resourceId }) => ({
        kind,
        resourceId,
        transactionId: entry?.id ?? null,
      })),
    ).toEqual(dependencies);
    const refusal = await reverse(batch).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ImportReversalBlockedError);
    expect(refusal).toMatchObject({ dependencies });
    expect(await state(batch)).toEqual(before);
  }

  /** Waits until this many sessions are blocked by a lock. */
  async function waitForBlocked(count: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await prisma().$queryRaw<{ blocked: number }[]>`
        SELECT count(*)::int AS blocked FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if ((row?.blocked ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('No session is waiting for a lock.');
  }

  /** Runs `write` in a transaction that commits only when released. */
  async function held(
    write: (tx: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<() => Promise<void>> {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const done = prisma().$transaction(
      async (tx) => {
        await write(tx);
        started();
        await gate;
      },
      { timeout: 50_000 },
    );
    await Promise.race([ready, done]);
    return async () => {
      release();
      await done;
    };
  }

  const holdAuditHead = (): Promise<() => Promise<void>> =>
    held(
      (tx) =>
        tx.$queryRaw`SELECT owner_id::text FROM financial_audit_chain_heads WHERE owner_id = ${ownerId}::uuid FOR UPDATE`,
    );

  it('INV-033 RF-080 CA-016: withdraws every entry from the balance and net worth and keeps batch, links, revisions and audit', async () => {
    const accountId = await account();
    const manual = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO transactions (id, owner_id, account_id, kind, amount_minor_units, currency_code, currency_minor_unit_scale, description, occurred_at, updated_at) VALUES (${manual}::uuid, ${ownerId}::uuid, ${accountId}::uuid, 'expense', 700, 'BRL', 2, 'Synthetic manual', ${new Date('2026-11-20T15:00:00.000Z')}, ${now})`;
    const sibling = await imported({
      accountId,
      rows: [
        {
          amount: '-1.00',
          date: '2026-11-02',
          description: 'Synthetic sibling',
          rowNumber: 1,
        },
      ],
    });
    const before = {
      balance: await balance(accountId),
      netWorth: await netWorth(),
    };
    expect(before.balance).toBe('992.00');

    const batch = await imported({
      accountId,
      rows: [
        ...statement,
        ...[3, 4, 5].map((rowNumber) => ({
          amount: '-10.00',
          date: `2026-11-1${String(rowNumber)}`,
          description: `Synthetic row ${String(rowNumber)}`,
          rowNumber,
        })),
      ],
    });
    expect(await balance(accountId)).toBe('3450.00');
    await change(batch.entry(3), 'archive');
    await change(batch.entry(4), 'move-to-trash');
    await change(batch.entry(5), 'move-to-trash');
    tick();
    const repository = transactions();
    await new TrashEliminator(
      repository,
      repository,
      new PrismaTransferRepository(prisma()),
      new PrismaTrashEliminationRepository(prisma()),
      clock,
      identifiers,
    ).eliminateTransaction(batch.entry(5), ownerId, ownerId);
    const rows = async (): Promise<
      ReadonlyMap<
        string,
        Awaited<ReturnType<PrismaClient['transaction']['findMany']>>[number]
      >
    > =>
      new Map(
        (
          await prisma().transaction.findMany({
            where: { importBatchId: batch.batchId },
          })
        ).map((entry) => [entry.id, entry]),
      );
    const old = await rows();
    const revisions = await prisma().transactionRevision.count();

    expect(await impact(batch)).toMatchObject({
      dependencies: { items: [], totalCount: 0 },
      entries: {
        active: 2,
        archived: 1,
        // Archiving and trashing are not edits.
        editedCount: 0,
        eliminated: 1,
        toReverse: 4,
        totalCount: 5,
        trashed: 1,
      },
      reversible: true,
    });
    const key = randomUUID();
    // The whole batch has five entries, but one is already eliminated.
    const untouched = await state(batch);
    await expect(
      reverse(batch, { confirmedCount: 5, idempotencyKey: key }),
    ).rejects.toBeInstanceOf(ImportReversalConfirmationError);
    expect(await state(batch)).toEqual(untouched);
    const result = await reverse(batch, {
      confirmedCount: 4,
      idempotencyKey: key,
    });
    const reversedAt = now;
    expect(result).toMatchObject({
      alreadyEliminatedCount: 1,
      reversedCount: 4,
    });
    expect({
      balance: await balance(accountId),
      netWorth: await netWorth(),
    }).toEqual(before);

    const current = await rows();
    expect(current.size).toBe(5);
    expect(current.get(batch.entry(5))).toEqual(old.get(batch.entry(5)));
    for (const rowNumber of [1, 2, 3, 4]) {
      const id = batch.entry(rowNumber);
      const previous = old.get(id);
      if (previous === undefined) throw new Error('Missing entry.');
      expect(current.get(id)).toEqual({
        ...previous,
        eliminatedAt: reversedAt,
        lifecycle: 'trashed',
        trashedAt: previous.trashedAt ?? reversedAt,
        updatedAt: reversedAt,
        version: previous.version + 1,
      });
      await expect(change(id, 'restore-from-trash')).rejects.toThrow();
    }
    expect(await prisma().transactionRevision.count()).toBe(revisions);
    expect(
      await prisma().importBatch.findUniqueOrThrow({
        where: { id: batch.batchId },
      }),
    ).toMatchObject({
      confirmedAt: result.batch.toSnapshot().confirmedAt,
      contentSha256: 'a'.repeat(64),
      reversedAt,
      status: 'reversed',
      version: batch.version + 1,
    });
    const events = await prisma().financialAuditEvent.findMany({
      where: { occurredAt: reversedAt, ownerId },
    });
    expect(
      events.map((event) => `${event.action} ${event.resourceId}`).sort(),
    ).toEqual(
      [
        ...[1, 2, 3, 4].map((row) => `eliminated ${batch.entry(row)}`),
        `updated ${batch.batchId}`,
      ].sort(),
    );
    const [chain] = await prisma().$queryRaw<
      { first_invalid_sequence: bigint | null }[]
    >`SELECT * FROM verify_financial_audit_chain(${ownerId}::uuid)`;
    expect(chain?.first_invalid_sequence).toBeNull();

    // The retry returns the original result; nothing is written again.
    const after = await state(batch);
    const retry = await reverse(batch, {
      confirmedCount: 4,
      idempotencyKey: key,
    });
    expect(retry.batch.toSnapshot()).toEqual(result.batch.toSnapshot());
    expect(retry.reversedCount).toBe(4);
    await expect(
      reverse(sibling, { idempotencyKey: key }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(
      reverse(batch, { version: batch.version + 1 }),
    ).rejects.toBeInstanceOf(ImportBatchNotReversibleError);
    expect(await state(batch)).toEqual(after);
  });

  it('INV-033 CA-016: a failure after the entries were withdrawn leaves every record with its original effect', async () => {
    const batch = await imported();
    const before = await state(batch);
    const key = randomUUID();
    const real = reversals();
    // Fails while storing the response, after entries and audit.
    await expect(
      reverse(batch, {
        idempotencyKey: key,
        repository: {
          reverseAtomically: (request, write) =>
            real.reverseAtomically(request, write, () => {
              throw new Error('Synthetic failure after the writes.');
            }),
        },
      }),
    ).rejects.toThrow('Synthetic failure after the writes.');
    expect(await state(batch)).toEqual(before);
    // Fails in PostgreSQL while writing the audit, after the entries.
    const repeated = randomUUID();
    await expect(
      reverse(batch, {
        idempotencyKey: key,
        identifiers: { generate: () => repeated },
      }),
    ).rejects.toThrow();
    expect(await state(batch)).toEqual(before);
    // The key was never consumed.
    expect(await reverse(batch, { idempotencyKey: key })).toMatchObject({
      reversedCount: 2,
    });
    expect(await balance(batch.accountId)).toBe('1000.00');
  });

  it('INV-036: another owner gets not found and changes nothing; a stale version or an unconfirmed batch is refused', async () => {
    const batch = await imported();
    const preview = await stage(batch.accountId, [
      {
        amount: '-3.00',
        date: '2026-10-01',
        description: 'Synthetic preview',
        rowNumber: 1,
      },
    ]);
    const before = await state(batch);
    await expect(impact(batch, otherOwner)).rejects.toBeInstanceOf(
      ImportBatchNotFoundError,
    );
    await expect(
      reverse(batch, { actorId: otherOwner }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      reverse(batch, { version: batch.version - 1 }),
    ).rejects.toBeInstanceOf(ImportBatchConflictError);
    await expect(
      reverse({ ...batch, batchId: preview.id, version: preview.version }),
    ).rejects.toBeInstanceOf(ImportBatchNotReversibleError);
    expect(await state(batch)).toEqual(before);
  });

  it('RN-042: descriptive edits and tags do not block', async () => {
    const batch = await imported();
    const repository = transactions();
    const entry = await prisma().transaction.findUniqueOrThrow({
      where: { id: batch.entry(1) },
    });
    tick();
    await new UpdateOwnedTransactionUseCase(
      repository,
      repository,
      new PrismaAccountRepository(prisma()),
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      amount: '12.00',
      description: 'Synthetic bakery, corrected by hand',
      expectedVersion: entry.version,
      kind: 'expense',
      occurredAt: entry.occurredAt,
      transactionId: entry.id,
    });
    await prisma().$transaction([
      prisma().$executeRaw`SET LOCAL session_replication_role = replica`,
      prisma()
        .$executeRaw`INSERT INTO transaction_tags (transaction_id, tag_id, owner_id) VALUES (${entry.id}::uuid, ${randomUUID()}::uuid, ${ownerId}::uuid)`,
    ]);
    expect(await impact(batch)).toMatchObject({
      entries: { editedCount: 1, toReverse: 2 },
      reversible: true,
    });
    expect(await reverse(batch)).toMatchObject({ reversedCount: 2 });
  });

  it('RN-042: edited amounts, dates and descriptions are counted once per entry and withdrawn too', async () => {
    const rows = [1, 2, 3, 4, 5, 6].map((rowNumber) => ({
      amount: '-10.00',
      date: `2026-11-1${String(rowNumber)}`,
      description: `Synthetic edit ${String(rowNumber)}`,
      rowNumber,
    }));
    const batch = await imported({ rows });
    const edit = async (
      rowNumber: number,
      values: Partial<{
        amount: string;
        description: string;
        kind: 'expense' | 'income';
        observations: string;
        occurredAt: Date;
      }>,
    ): Promise<void> => {
      const repository = transactions();
      const entry = await prisma().transaction.findUniqueOrThrow({
        where: { id: batch.entry(rowNumber) },
      });
      tick();
      await new UpdateOwnedTransactionUseCase(
        repository,
        repository,
        new PrismaAccountRepository(prisma()),
        clock,
        identifiers,
      ).execute({
        actorId: ownerId,
        amount: '10.00',
        description: entry.description ?? '',
        expectedVersion: entry.version,
        kind: 'expense',
        occurredAt: entry.occurredAt,
        transactionId: entry.id,
        ...values,
      });
    };
    await edit(1, { amount: '11.00' });
    await edit(1, { amount: '12.00', description: 'Synthetic twice' });
    await edit(2, { occurredAt: new Date('2026-11-20T15:00:00.000Z') });
    await edit(3, { description: 'Synthetic renamed' });
    await edit(6, { kind: 'income' });
    // Notes and classification leave the imported facts alone.
    await edit(4, { observations: 'Synthetic note' });
    const category = randomUUID();
    await prisma().transactionRevision.create({
      data: {
        actorId: ownerId,
        after: { categoryId: category },
        before: { categoryId: null },
        id: randomUUID(),
        newVersion: 99,
        occurredAt: now,
        ownerId,
        previousVersion: 98,
        transactionId: batch.entry(5),
      },
    });
    expect(await balance(batch.accountId)).toBe('958.00');
    expect(await impact(batch)).toMatchObject({
      entries: { editedCount: 4, toReverse: 6 },
      reversible: true,
    });
    expect(await reverse(batch)).toMatchObject({ reversedCount: 6 });
    expect(await balance(batch.accountId)).toBe('1000.00');
  });

  it('INV-034: a refund blocks until its entry is in the trash, and cannot come back after the reversal', async () => {
    const batch = await imported();
    tick();
    const link = await refund(batch);
    await expectBlocked(batch, [
      { kind: 'refund', resourceId: link.id, transactionId: batch.entry(1) },
    ]);
    const { id: refundEntry } = link.entry.toSnapshot();
    expect((await impact(batch)).dependencies.items).toMatchObject([
      { dependentEntry: { id: refundEntry, occurredOn: civilDate(now) } },
    ]);
    await change(refundEntry, 'move-to-trash');
    expect(await reverse(batch)).toMatchObject({ reversedCount: 2 });
    await expect(
      change(refundEntry, 'restore-from-trash'),
    ).rejects.toBeInstanceOf(LinkedRefundConflictError);
    expect(await balance(batch.accountId)).toBe('1000.00');
  });

  it('INV-034: a balance reconciled after the import blocks; an earlier one does not', async () => {
    const accountId = await account();
    tick();
    await adjust(accountId, '900.00');
    const batch = await imported({ accountId });
    expect(await impact(batch)).toMatchObject({ reversible: true });
    tick();
    const adjustment = await adjust(accountId, '3000.00');
    await expectBlocked(batch, [
      {
        kind: 'reconciliation',
        resourceId: adjustment.id,
        transactionId: null,
      },
    ]);
    expect((await impact(batch)).dependencies.items).toMatchObject([
      {
        dependentEntry: {
          id: adjustment.transactionId,
          occurredOn: civilDate(now),
        },
        entry: null,
      },
    ]);
    // An adjustment of another account says nothing about this batch.
    await adjust(await account(), '1.00');
    await change(adjustment.transactionId, 'move-to-trash');
    expect(await reverse(batch)).toMatchObject({ reversedCount: 2 });
    expect(await balance(accountId)).toBe('900.00');
  });

  it('INV-034: a goal contribution blocks until the distribution is cleared', async () => {
    const batch = await imported();
    const goalId = await goal();
    tick();
    const first = await contribute(batch, [{ amount: '100.00', goalId }]);
    await expectBlocked(batch, [
      {
        kind: 'goal-contribution',
        resourceId: goalId,
        transactionId: batch.entry(2),
      },
    ]);
    tick();
    await contribute(batch, [], first.version);
    expect(await reverse(batch)).toMatchObject({ reversedCount: 2 });
  });

  it('INV-034: the contribution of an entry already in the trash counts zero and does not block', async () => {
    const batch = await imported();
    const goalId = await goal();
    tick();
    await contribute(batch, [{ amount: '100.00', goalId }]);
    await change(batch.entry(2), 'move-to-trash');
    expect(await reverse(batch)).toMatchObject({ reversedCount: 2 });
    const positions = await new PrismaGoalContributionRepository(
      prisma(),
    ).listPositionsForGoals(ownerId, [goalId]);
    expect(positions.get(goalId)).toMatchObject([
      { sourceLifecycle: 'trashed', sourceTransactionId: batch.entry(2) },
    ]);
  });

  // No use case attaches these facts to an existing entry today, so the rows
  // are written without the foreign keys of their own parents.
  it.each<
    Readonly<{
      kind: string;
      table: string;
      insert: (id: string, entryId: string) => Prisma.PrismaPromise<number>;
    }>
  >([
    {
      insert: (id, entryId) =>
        prisma()
          .$executeRaw`INSERT INTO transfers (id, owner_id, source_transaction_id, destination_transaction_id, created_at) VALUES (${id}::uuid, ${ownerId}::uuid, ${entryId}::uuid, ${randomUUID()}::uuid, ${now})`,
      kind: 'transfer',
      table: 'transfers',
    },
    {
      insert: (id, entryId) =>
        prisma()
          .$executeRaw`INSERT INTO transfers (id, owner_id, source_transaction_id, destination_transaction_id, created_at) VALUES (${id}::uuid, ${ownerId}::uuid, ${randomUUID()}::uuid, ${entryId}::uuid, ${now})`,
      kind: 'transfer',
      table: 'transfers',
    },
    {
      insert: (id, entryId) =>
        prisma()
          .$executeRaw`INSERT INTO invoice_settlements (id, owner_id, card_id, invoice_closes_on, account_id, transaction_id, amount_minor_units, currency_code, currency_minor_unit_scale, paid_at, created_at) VALUES (${id}::uuid, ${ownerId}::uuid, ${randomUUID()}::uuid, '2026-11-30', ${randomUUID()}::uuid, ${entryId}::uuid, 1200, 'BRL', 2, ${now}, ${now})`,
      kind: 'card-settlement',
      table: 'invoice_settlements',
    },
    {
      insert: (id, entryId) =>
        prisma()
          .$executeRaw`INSERT INTO investment_events (id, owner_id, investment_id, kind, amount_minor_units, currency_code, currency_minor_unit_scale, occurred_at, time_zone, occurred_on, account_id, transaction_id, lifecycle, created_at, updated_at, version) VALUES (${id}::uuid, ${ownerId}::uuid, ${randomUUID()}::uuid, 'contribution', 1200, 'BRL', 2, ${now}, 'America/Sao_Paulo', '2026-11-29', ${randomUUID()}::uuid, ${entryId}::uuid, 'active', ${now}, ${now}, 1)`,
      kind: 'investment-event',
      table: 'investment_events',
    },
    {
      insert: (id, entryId) =>
        prisma()
          .$executeRaw`INSERT INTO forecast_occurrence_resolutions (id, owner_id, source, forecast_event_id, state, transaction_id, projected_snapshot, created_at, version) VALUES (${id}::uuid, ${ownerId}::uuid, 'event', ${randomUUID()}::uuid, 'confirmed', ${entryId}::uuid, '{}'::jsonb, ${now}, 1)`,
      kind: 'forecast-realization',
      table: 'forecast_occurrence_resolutions',
    },
  ])(
    'INV-034: a $kind resting on an entry blocks',
    async ({ insert, kind, table }) => {
      const batch = await imported();
      const id = randomUUID();
      const detached = (
        write: Prisma.PrismaPromise<number>,
      ): Promise<unknown> =>
        prisma().$transaction([
          prisma().$executeRaw`SET LOCAL session_replication_role = replica`,
          write,
        ]);
      await detached(insert(id, batch.entry(1)));
      await expectBlocked(batch, [
        { kind, resourceId: id, transactionId: batch.entry(1) },
      ]);
      // An undone realization keeps its row and stops blocking.
      await detached(
        prisma().$executeRawUnsafe(
          table === 'forecast_occurrence_resolutions'
            ? `UPDATE ${table} SET undone_at = created_at WHERE id = $1::uuid`
            : `DELETE FROM ${table} WHERE id = $1::uuid`,
          id,
        ),
      );
      expect(await reverse(batch)).toMatchObject({ reversedCount: 2 });
    },
  );

  // Fails when a migration adds a reference to entries that the catalogue of
  // ADR-055 does not classify.
  it('INV-034: every table that references an entry is classified', async () => {
    const references = await prisma().$queryRaw<{ name: string }[]>`
      SELECT DISTINCT conrelid::regclass::text AS name FROM pg_constraint
      WHERE contype = 'f' AND confrelid = 'transactions'::regclass`;
    const blocking = [
      'balance_adjustments',
      'forecast_occurrence_resolutions',
      'goal_contribution_sources',
      'investment_events',
      'invoice_settlements',
      'refund_links',
      'transfers',
    ];
    const notFinancial = [
      'transaction_idempotency',
      'transaction_revisions',
      'transaction_tags',
    ];
    expect(references.map(({ name }) => name).sort()).toEqual(
      [...blocking, ...notFinancial].sort(),
    );
  });

  it('INV-034: a refund still uncommitted when the reversal starts is waited for and blocks it', async () => {
    const batch = await imported();
    const entryId = randomUUID();
    const linkId = randomUUID();
    // The writes of the refund module, held open before the commit.
    const commit = await held(async (tx) => {
      await tx.$executeRaw`INSERT INTO transactions (id, owner_id, account_id, kind, amount_minor_units, currency_code, currency_minor_unit_scale, description, occurred_at, updated_at) VALUES (${entryId}::uuid, ${ownerId}::uuid, ${batch.accountId}::uuid, 'income', 500, 'BRL', 2, 'Synthetic refund', ${now}, ${now})`;
      await tx.refundLink.create({
        data: {
          createdAt: now,
          entryTransactionId: entryId,
          expenseTransactionId: batch.entry(1),
          requestFingerprint: 'a'.repeat(64),
          id: linkId,
          idempotencyKey: randomUUID(),
          kind: 'refund',
          ownerId,
        },
      });
    });
    const outcome = reverse(batch).catch((error: unknown) => error);
    await waitForBlocked(1);
    await commit();
    const refusal = await outcome;
    expect(refusal).toBeInstanceOf(ImportReversalBlockedError);
    expect(refusal).toMatchObject({
      dependencies: [
        { kind: 'refund', resourceId: linkId, transactionId: batch.entry(1) },
      ],
    });
    expect(await balance(batch.accountId)).toBe('3493.00');
  });

  it('INV-034: a refund or contribution started during the reversal waits and is refused', async () => {
    const batch = await imported();
    const goalId = await goal();
    const release = await holdAuditHead();
    // The reversal now holds the entries and waits for the audit head.
    const reversal = reverse(batch);
    await waitForBlocked(1);
    const links = Promise.allSettled([
      refund(batch),
      contribute(batch, [{ amount: '100.00', goalId }]),
    ]);
    await waitForBlocked(3);
    await release();
    expect(await reversal).toMatchObject({ reversedCount: 2 });
    const [refunded, contributed] = await links;
    expect(refunded).toMatchObject({
      reason: expect.any(LinkedRefundUnavailableError) as unknown,
      status: 'rejected',
    });
    expect(contributed).toMatchObject({
      reason: expect.any(ContributionSourceUnavailableError) as unknown,
      status: 'rejected',
    });
    expect(await balance(batch.accountId)).toBe('1000.00');
  });

  it('RII-026: tags and classification waiting for the reversal never touch an eliminated entry', async () => {
    const batch = await imported();
    const event = (): FinancialAuditEvent =>
      FinancialAuditEvent.create({
        action: 'updated',
        actorId: ownerId,
        id: randomUUID(),
        occurredAt: now,
        ownerId,
        resourceId: batch.entry(1),
        resourceType: 'transaction',
      });
    const release = await holdAuditHead();
    const reversal = reverse(batch);
    await waitForBlocked(1);
    const writes = Promise.all([
      new PrismaTransactionTagRepository(prisma()).replaceForOwner(
        batch.entry(1),
        ownerId,
        [randomUUID()],
        event(),
      ),
      new PrismaTransactionClassificationRepository(prisma()).replaceForOwner(
        batch.entry(1),
        ownerId,
        { categoryId: null, costCenterId: null, subcategoryId: null },
        event(),
      ),
    ]);
    await waitForBlocked(3);
    await release();
    await reversal;
    expect(await writes).toEqual([
      'transaction-not-found',
      'transaction-not-found',
    ]);
  });

  // Fails if the candidates are locked in storage order: a reversal, which
  // goes by id, would then deadlock with the confirmation.
  it('ADR-055: a confirmation locks its duplicate candidates by id', async () => {
    const accountId = await account();
    const [low, high] = [randomUUID(), randomUUID()].sort();
    if (low === undefined || high === undefined) throw new Error('No ids.');
    const candidates = [
      { amount: '-12.00', date: '2026-11-28', id: high },
      { amount: '-13.00', date: '2026-11-29', id: low },
    ];
    for (const { amount, date, id } of candidates) {
      await prisma()
        .$executeRaw`INSERT INTO transactions (id, owner_id, account_id, kind, amount_minor_units, currency_code, currency_minor_unit_scale, description, occurred_at, updated_at) VALUES (${id}::uuid, ${ownerId}::uuid, ${accountId}::uuid, 'expense', ${amount.replace(/\D/gu, '')}::numeric, 'BRL', 2, 'Synthetic market', ${new Date(`${date}T15:00:00.000Z`)}, ${now})`;
    }
    const staged = await stage(
      accountId,
      candidates.map(({ amount, date }, index) => ({
        amount,
        date,
        description: 'Synthetic market',
        rowNumber: index + 1,
      })),
    );
    const version = async (): Promise<number> =>
      (
        await prisma().importBatch.findUniqueOrThrow({
          where: { id: staged.id },
        })
      ).version;
    for (const { id: rowId } of await prisma().importStagedRow.findMany({
      where: { batchId: staged.id },
    })) {
      tick();
      await new DecideImportDuplicateUseCase(batches(), clock).execute({
        actorId: ownerId,
        batchId: staged.id,
        decision: 'keep_both',
        rowId,
        version: await version(),
      });
    }
    const release = await held(
      (tx) =>
        tx.$queryRaw`SELECT id FROM transactions WHERE id = ${low}::uuid FOR UPDATE`,
    );
    tick();
    const confirmation = new ConfirmImportBatchUseCase(
      batches(),
      accountsDirectory,
      { timeZoneOf: () => Promise.resolve('America/Sao_Paulo') },
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      batchId: staged.id,
      idempotencyKey: randomUUID(),
      version: await version(),
    });
    await waitForBlocked(1);
    expect(
      await prisma()
        .$queryRaw`SELECT id FROM transactions WHERE id = ${high}::uuid FOR UPDATE SKIP LOCKED`,
    ).toHaveLength(1);
    await release();
    expect(await confirmation).toMatchObject({ importedCount: 2 });
  });

  // The other financial writes of the owner wait for the audit head and give
  // up after the 5 s of a default Prisma transaction.
  it('INV-033: reverses the 10 000 row limit and frees the audit head before other writers give up', async () => {
    const batch = await imported({
      rows: Array.from({ length: 10_000 }, (_, index) => ({
        amount: '-1.00',
        date: '2026-11-30',
        description: `Synthetic bulk ${String(index + 1)}`,
        rowNumber: index + 1,
      })),
    });
    const startedAt = performance.now();
    const progress = { settled: false };
    const reversal = reverse(batch).finally(() => {
      progress.settled = true;
    });
    // From the last free sample before the hold to the first one after it.
    let lastFree = startedAt;
    let heldFor = 0;
    let locked = false;
    while (!progress.settled) {
      const free = await prisma().$queryRaw<
        unknown[]
      >`SELECT 1 AS free FROM financial_audit_chain_heads WHERE owner_id = ${ownerId}::uuid FOR UPDATE SKIP LOCKED`;
      const sampledAt = performance.now();
      if (free.length === 0) locked = true;
      else {
        if (locked) heldFor = Math.max(heldFor, sampledAt - lastFree);
        locked = false;
        lastFree = sampledAt;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (locked) heldFor = Math.max(heldFor, performance.now() - lastFree);
    expect(await reversal).toMatchObject({ reversedCount: 10_000 });
    process.stdout.write(
      `Reversal of 10000 entries: ${String(Math.round(performance.now() - startedAt))} ms, audit head held for ${String(Math.round(heldFor))} ms\n`,
    );
    expect(heldFor).toBeGreaterThan(0);
    expect(heldFor).toBeLessThan(5_000);
    expect(await balance(batch.accountId)).toBe('1000.00');
    const [chain] = await prisma().$queryRaw<
      { first_invalid_sequence: bigint | null }[]
    >`SELECT * FROM verify_financial_audit_chain(${ownerId}::uuid)`;
    expect(chain?.first_invalid_sequence).toBeNull();
  }, 180_000);

  it('INV-034: a reconciliation racing the reversal is either seen by it or refused', async () => {
    // Reversal first: the adjustment computed a balance that no longer holds.
    const first = await imported();
    const release = await holdAuditHead();
    const reversal = reverse(first);
    await waitForBlocked(1);
    const late = adjust(first.accountId, '3000.00').catch(
      (error: unknown) => error,
    );
    await waitForBlocked(2);
    await release();
    expect(await reversal).toMatchObject({ reversedCount: 2 });
    expect(await late).toBeInstanceOf(BalanceAdjustmentBalanceConflictError);
    expect(await balance(first.accountId)).toBe('1000.00');

    // Adjustment first: it holds the audit head when the reversal arrives.
    const second = await imported();
    tick();
    const releaseSecond = await holdAuditHead();
    const adjustment = adjust(second.accountId, '3000.00');
    await waitForBlocked(1);
    const outcome = reverse(second).catch((error: unknown) => error);
    await waitForBlocked(2);
    await releaseSecond();
    const { id } = await adjustment;
    expect(await outcome).toMatchObject({
      dependencies: [
        { kind: 'reconciliation', resourceId: id, transactionId: null },
      ],
      name: 'ImportReversalBlockedError',
    });
    expect(await balance(second.accountId)).toBe('3000.00');
  });

  it('ADR-055: an adjustment survives an unrelated write of the owner', async () => {
    const accountId = await account();
    const release = await held((tx) =>
      insertFinancialAuditEvent(
        tx,
        FinancialAuditEvent.create({
          action: 'updated',
          actorId: ownerId,
          id: randomUUID(),
          occurredAt: now,
          ownerId,
          resourceId: accountId,
          resourceType: 'account',
        }),
      ),
    );
    const adjustment = adjust(accountId, '900.00');
    await waitForBlocked(1);
    await release();
    expect(await adjustment).toMatchObject({ accountId });
    expect(await balance(accountId)).toBe('900.00');
  });

  it('ADR-035 INV-033: concurrent reversals withdraw the batch once', async () => {
    const same = await imported();
    const key = randomUUID();
    const retries = await Promise.allSettled([
      reverse(same, { idempotencyKey: key }),
      reverse(same, { idempotencyKey: key }),
    ]);
    expect(retries.some((result) => result.status === 'fulfilled')).toBe(true);
    for (const result of retries) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(IdempotencyConflictError);
      }
    }
    expect(await reverse(same, { idempotencyKey: key })).toMatchObject({
      reversedCount: 2,
    });

    const other = await imported();
    const release = await holdAuditHead();
    const outcomes = Promise.allSettled([reverse(other), reverse(other)]);
    await waitForBlocked(2);
    await release();
    const settled = await outcomes;
    expect(
      settled.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const loser = settled.find((result) => result.status === 'rejected');
    expect(loser?.status === 'rejected' && loser.reason).toBeInstanceOf(
      ImportBatchConflictError,
    );
    for (const batch of [same, other]) {
      expect(
        await prisma().financialAuditEvent.count({
          where: { action: 'eliminated', resourceId: batch.entry(1) },
        }),
      ).toBe(1);
      expect(await balance(batch.accountId)).toBe('1000.00');
    }
  });

  it('RF-080: the same file can be imported again after the reversal, as a new batch without suspicions', async () => {
    const first = await imported();
    await reverse(first);
    // The confirmation would refuse an undecided suspicion (INV-031).
    const second = await imported({ accountId: first.accountId });
    expect(second.batchId).not.toBe(first.batchId);
    expect(second.entry(2)).not.toBe(first.entry(2));
    expect(await balance(first.accountId)).toBe('3488.00');
    expect(await impact(second)).toMatchObject({
      entries: { active: 2, totalCount: 2 },
    });
  });
});

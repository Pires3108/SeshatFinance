import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ChangeForecastEventLifecycleUseCase,
  ChangeOwnedTransactionLifecycleUseCase,
  ConfirmForecastOccurrenceUseCase,
  CreateForecastEventUseCase,
  CreateRecurrenceRuleUseCase,
  EventForecastSource,
  ForecastCalendar,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ForecastOccurrenceNotFoundError,
  GetForecastOccurrenceUseCase,
  GetOwnedAccountBalanceUseCase,
  IdempotencyConflictError,
  InvalidForecastRealizationReferenceError,
  ListForecastEventsUseCase,
  ListForecastOccurrencesUseCase,
  PauseRecurrenceRuleUseCase,
  RecurrenceForecastSource,
  ResumeRecurrenceRuleUseCase,
  ReviseRecurrenceRuleUseCase,
  TransactionRequiresForecastOccurrenceMutationError,
  TrashEliminator,
  UndoForecastOccurrenceRealizationUseCase,
  type ConfirmForecastOccurrenceCommand,
  type ForecastReferenceSources,
} from '@seshat/application';
import {
  Account,
  AccountType,
  Currency,
  encodeEventOccurrenceId,
  FinancialAuditEvent,
  Money,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import { PrismaCategoryRepository } from '../classifications/prisma-category-repository.js';
import { PrismaCostCenterRepository } from '../classifications/prisma-cost-center-repository.js';
import { PrismaCounterpartyRepository } from '../counterparties/prisma-counterparty-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaTransferRepository } from '../transfers/prisma-transfer-repository.js';
import { PrismaTrashEliminationRepository } from '../trash/prisma-trash-elimination-repository.js';
import { PrismaForecastEventRepository } from './prisma-forecast-event-repository.js';
import { PrismaForecastOccurrenceResolutionRepository } from './prisma-forecast-occurrence-resolution-repository.js';
import { PrismaRecurrenceRuleRepository } from './prisma-recurrence-rule-repository.js';

const ownerId = '55555555-5555-4555-8555-555555555555';
const otherOwnerId = '66666666-6666-4666-8666-666666666666';
const accountId = '77777777-7777-4777-8777-777777777777';
const brl = Currency.create('BRL', 2);
// 2026-12-01 12:00 in São Paulo.
const now = new Date('2026-12-01T15:00:00.000Z');
const clock = { now: (): Date => now };
const calendar = new ForecastCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);
const uuids = { generate: (): string => randomUUID() };

/**
 * US-062 in PostgreSQL: a confirmation records the holder's declaration
 * that a projected occurrence happened outside Seshat Finance (INV-001,
 * INV-002). It writes at most one active transaction per occurrence under
 * retries and concurrency (INV-021), rolls back entirely on failure, and the
 * projection stops counting what became real (INV-020).
 */
describe('forecast occurrence realization in PostgreSQL (US-062, ADR-045)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;
  let ruleId = '';
  let eventId = '';

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await sql.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    client = createPrismaClient(container.getConnectionUri());
    await new PrismaAccountRepository(client).insert(
      Account.create({
        color: null,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        description: null,
        icon: null,
        id: accountId,
        initialBalance: Money.fromDecimal('1000.00', brl),
        institution: null,
        name: 'Conta corrente',
        ownerId,
        type: AccountType.create('checking-account'),
      }),
      FinancialAuditEvent.create({
        action: 'created',
        actorId: ownerId,
        id: randomUUID(),
        occurredAt: new Date('2026-01-01T12:00:00.000Z'),
        ownerId,
        resourceId: accountId,
        resourceType: 'account',
      }),
    );
    const rule = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '50.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Academia',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-12-05',
    });
    ruleId = rule.rule.id;
    const event = await new CreateForecastEventUseCase(
      events(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '300.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Freela',
      dueOn: '2026-12-10',
      idempotencyKey: randomUUID(),
      kind: 'income',
      mandatory: false,
    });
    eventId = event.event.id;
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await sql?.end();
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  function db(): Client {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    return sql;
  }

  function rules(): PrismaRecurrenceRuleRepository {
    return new PrismaRecurrenceRuleRepository(prisma());
  }

  function events(): PrismaForecastEventRepository {
    return new PrismaForecastEventRepository(prisma());
  }

  function resolutions(): PrismaForecastOccurrenceResolutionRepository {
    return new PrismaForecastOccurrenceResolutionRepository(prisma());
  }

  function references(): ForecastReferenceSources {
    return {
      accounts: new PrismaAccountRepository(prisma()),
      categories: new PrismaCategoryRepository(prisma()),
      costCenters: new PrismaCostCenterRepository(prisma()),
      counterparties: new PrismaCounterpartyRepository(prisma()),
    };
  }

  function locator(): ForecastOccurrenceLocator {
    return new ForecastOccurrenceLocator(rules(), events());
  }

  function confirmer(
    identifiers: { generate: () => string } = uuids,
  ): ConfirmForecastOccurrenceUseCase {
    return new ConfirmForecastOccurrenceUseCase(
      locator(),
      resolutions(),
      references(),
      calendar,
      clock,
      identifiers,
    );
  }

  function occurrence(date: string): string {
    return `r.${ruleId}.1.${date}`;
  }

  function command(
    occurrenceId: string,
    overrides: Partial<ConfirmForecastOccurrenceCommand> = {},
  ): ConfirmForecastOccurrenceCommand {
    return {
      accountId,
      actorId: ownerId,
      amount: '52.30',
      idempotencyKey: randomUUID(),
      occurredOn: '2026-12-01',
      occurrenceId,
      ...overrides,
    };
  }

  /** Signed sum of active entries by independent SQL (minor units). */
  async function ledger(): Promise<{ count: number; signed: string }> {
    const result = await db().query<{ count: string; signed: string }>(
      `SELECT COUNT(*)::text AS count,
              COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_minor_units
                                ELSE -amount_minor_units END), 0)::text
                AS signed
         FROM transactions
        WHERE account_id = $1 AND lifecycle = 'active'`,
      [accountId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('Ledger row is missing.');
    return { count: Number(row.count), signed: row.signed };
  }

  async function count(table: string, where = 'TRUE'): Promise<number> {
    const result = await db().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ${table} WHERE ${where}`,
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  async function balance(): Promise<string> {
    return (
      await new GetOwnedAccountBalanceUseCase(
        new PrismaAccountRepository(prisma()),
        new PrismaTransactionRepository(prisma()),
      ).execute(accountId, ownerId)
    ).toDecimal();
  }

  function projection(): ListForecastOccurrencesUseCase {
    return new ListForecastOccurrencesUseCase(
      [
        new RecurrenceForecastSource(rules()),
        new EventForecastSource(events()),
      ],
      calendar,
      resolutions(),
    );
  }

  async function projectedIds(): Promise<string[]> {
    return (await projection().execute({ actorId: ownerId })).occurrences.map(
      (item) => item.id,
    );
  }

  /** A monthly rule of its own that starts today, so it can move today. */
  async function ruleStartingToday(description: string): Promise<string> {
    const created = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '80.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description,
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-12-01',
    });
    return created.rule.id;
  }

  async function ruleVersion(id: string): Promise<number> {
    return (await rules().findByIdForOwner(id, ownerId))?.version ?? 0;
  }

  async function getState(occurrenceId: string): Promise<string> {
    return (
      await new GetForecastOccurrenceUseCase(locator(), resolutions()).execute({
        actorId: ownerId,
        occurrenceId,
      })
    ).state;
  }

  /**
   * INV-021 across versions: today's date was confirmed under v1, then a
   * change from today moved the date to a later version. The date stays
   * resolved: it is not projected again and cannot be confirmed twice.
   */
  async function expectStillResolved(
    id: string,
    confirmedId: string,
    movedId: string,
  ): Promise<void> {
    const ids = await projectedIds();
    expect(ids).not.toContain(confirmedId);
    expect(ids).not.toContain(movedId);
    const before = await ledger();
    await expect(confirmer().execute(command(movedId))).rejects.toThrow(
      ForecastOccurrenceAlreadyResolvedError,
    );
    expect(await ledger()).toEqual(before);
    expect(await getState(confirmedId)).toBe('confirmed');
    expect(await getState(movedId)).toBe('confirmed');
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `rule_id = '${id}' AND undone_at IS NULL`,
      ),
    ).toBe(1);
  }

  it('lets five concurrent confirmations with different keys write exactly one transaction', async () => {
    const id = occurrence('2026-12-05');
    const before = await ledger();
    const externalBefore = await Promise.all(
      ['transfers', 'invoice_settlements', 'investment_events'].map((table) =>
        count(table),
      ),
    );
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () => confirmer().execute(command(id))),
    );
    const fulfilled = outcomes.filter((item) => item.status === 'fulfilled');
    const rejected = outcomes.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const item of rejected) {
      expect(item.reason).toBeInstanceOf(
        ForecastOccurrenceAlreadyResolvedError,
      );
    }
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `rule_id = '${ruleId}' AND scheduled_on = '2026-12-05'`,
      ),
    ).toBe(1);
    // The balance changed once, by the declared 52,30 expense.
    const after = await ledger();
    expect(after.count).toBe(before.count + 1);
    expect(BigInt(after.signed) - BigInt(before.signed)).toBe(-5230n);
    expect(await balance()).toBe('947.70');
    // INV-001 / INV-002: only internal records; nothing else was written.
    expect(
      await Promise.all(
        ['transfers', 'invoice_settlements', 'investment_events'].map((table) =>
          count(table),
        ),
      ),
    ).toEqual(externalBefore);
    expect(
      await count(
        'financial_audit_events',
        `resource_type = 'forecast-occurrence'`,
      ),
    ).toBe(1);
    // INV-020: the confirmed occurrence leaves the projection.
    expect(await projectedIds()).not.toContain(id);
    expect(
      (
        await new GetForecastOccurrenceUseCase(
          locator(),
          resolutions(),
        ).execute({ actorId: ownerId, occurrenceId: id })
      ).state,
    ).toBe('confirmed');
  });

  it('replays the original response after commit and refuses a divergent payload', async () => {
    const id = occurrence('2027-01-05');
    const key = randomUUID();
    const first = await confirmer().execute(
      command(id, { idempotencyKey: key }),
    );
    const before = await ledger();
    const replay = await confirmer().execute(
      command(id, { idempotencyKey: key }),
    );
    expect(replay.resolution?.id).toBe(first.resolution?.id);
    expect(replay.resolution?.transactionId).toBe(
      first.resolution?.transactionId,
    );
    expect(await ledger()).toEqual(before);
    await expect(
      confirmer().execute(
        command(id, { amount: '99.00', idempotencyKey: key }),
      ),
    ).rejects.toThrow(IdempotencyConflictError);
    expect(await ledger()).toEqual(before);
  });

  it('rolls back everything when the audit fails after the transaction insert', async () => {
    const id = occurrence('2027-02-05');
    const before = await ledger();
    const resolutionsBefore = await count('forecast_occurrence_resolutions');
    const keysBefore = await count('idempotency_records');
    // Ids: transaction, resolution, then the same id for both audits, so the
    // second audit insert violates its primary key mid-transaction.
    const duplicate = randomUUID();
    let calls = 0;
    const failing = {
      generate: (): string => {
        calls += 1;
        return calls >= 3 ? duplicate : randomUUID();
      },
    };
    await expect(confirmer(failing).execute(command(id))).rejects.toThrow();
    expect(await ledger()).toEqual(before);
    expect(await count('forecast_occurrence_resolutions')).toBe(
      resolutionsBefore,
    );
    expect(await count('idempotency_records')).toBe(keysBefore);
    expect(await count('financial_audit_events', `id = '${duplicate}'`)).toBe(
      0,
    );
    expect(await projectedIds()).toContain(id);
    expect(
      (
        await new GetForecastOccurrenceUseCase(
          locator(),
          resolutions(),
        ).execute({ actorId: ownerId, occurrenceId: id })
      ).state,
    ).toBe('projected');
  });

  it('isolates holders: another holder cannot read or confirm the occurrence', async () => {
    const id = occurrence('2027-03-05');
    const before = await ledger();
    await expect(
      confirmer().execute(command(id, { actorId: otherOwnerId })),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      new GetForecastOccurrenceUseCase(locator(), resolutions()).execute({
        actorId: otherOwnerId,
        occurrenceId: occurrence('2026-12-05'),
      }),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    expect(await ledger()).toEqual(before);
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `owner_id = '${otherOwnerId}'`,
      ),
    ).toBe(0);
  });

  it('undoes, refuses restoring the trashed entry, and re-confirms with one active transaction', async () => {
    const id = occurrence('2027-04-05');
    const before = await ledger();
    const confirmed = await confirmer().execute(command(id));
    const transactionId = confirmed.resolution?.transactionId ?? '';
    const undo = new UndoForecastOccurrenceRealizationUseCase(
      resolutions(),
      clock,
      uuids,
      locator(),
    );
    const undone = await undo.execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId: id,
    });
    expect(undone.state).toBe('projected');
    expect(await ledger()).toEqual(before);
    expect(await projectedIds()).toContain(id);
    const transactions = new PrismaTransactionRepository(prisma());
    await expect(
      new ChangeOwnedTransactionLifecycleUseCase(
        transactions,
        transactions,
        clock,
        uuids,
      ).execute({
        action: 'restore-from-trash',
        actorId: ownerId,
        transactionId,
      }),
    ).rejects.toThrow(TransactionRequiresForecastOccurrenceMutationError);

    const again = await confirmer().execute(command(id, { amount: '50.00' }));
    expect(again.resolution?.transactionId).not.toBe(transactionId);
    const after = await ledger();
    expect(after.count).toBe(before.count + 1);
    expect(BigInt(after.signed) - BigInt(before.signed)).toBe(-5000n);
    const scope = `rule_id = '${ruleId}' AND scheduled_on = '2027-04-05'`;
    expect(await count('forecast_occurrence_resolutions', scope)).toBe(2);
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `${scope} AND undone_at IS NULL`,
      ),
    ).toBe(1);
  });

  it('keeps a date confirmed under v1 resolved after a revise from today (INV-021)', async () => {
    const id = await ruleStartingToday('Aluguel');
    const confirmedId = `r.${id}.1.2026-12-01`;
    const confirmed = await confirmer().execute(command(confirmedId));
    await new ReviseRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      actorId: ownerId,
      amount: '85.00',
      effectiveFrom: '2026-12-01',
      expectedVersion: await ruleVersion(id),
      ruleId: id,
    });
    const movedId = `r.${id}.2.2026-12-01`;
    await expectStillResolved(id, confirmedId, movedId);
    expect(await projectedIds()).toContain(`r.${id}.2.2027-01-01`);

    // Undo answers with the id of the version that owns the date now (L2).
    const undone = await new UndoForecastOccurrenceRealizationUseCase(
      resolutions(),
      clock,
      uuids,
      locator(),
    ).execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId: confirmedId,
    });
    expect(undone.occurrence.id).toBe(movedId);
    expect(undone.occurrence.amount.toDecimal()).toBe('85.00');
    expect(await projectedIds()).toContain(movedId);
  });

  it('keeps a date confirmed under v1 resolved after a pause and a resume from today (INV-021)', async () => {
    const id = await ruleStartingToday('Condomínio');
    const confirmedId = `r.${id}.1.2026-12-01`;
    await confirmer().execute(command(confirmedId));
    const pause = new PauseRecurrenceRuleUseCase(
      rules(),
      calendar,
      clock,
      uuids,
    );
    const resume = new ResumeRecurrenceRuleUseCase(
      rules(),
      calendar,
      clock,
      uuids,
    );
    await pause.execute({
      actorId: ownerId,
      expectedVersion: await ruleVersion(id),
      from: '2026-12-01',
      ruleId: id,
    });
    await resume.execute({
      actorId: ownerId,
      expectedVersion: await ruleVersion(id),
      from: '2026-12-01',
      ruleId: id,
    });
    await expectStillResolved(id, confirmedId, `r.${id}.3.2026-12-01`);
  });

  it('checks the account again inside the transaction: an archive that won the race refuses it (L1)', async () => {
    const archivedId = randomUUID();
    const archived = Account.create({
      color: null,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      description: null,
      icon: null,
      id: archivedId,
      initialBalance: Money.fromDecimal('0.00', brl),
      institution: null,
      name: 'Conta arquivada',
      ownerId,
      type: AccountType.create('checking-account'),
    });
    await new PrismaAccountRepository(prisma()).insert(
      archived,
      FinancialAuditEvent.create({
        action: 'created',
        actorId: ownerId,
        id: randomUUID(),
        occurredAt: new Date('2026-01-01T12:00:00.000Z'),
        ownerId,
        resourceId: archivedId,
        resourceType: 'account',
      }),
    );
    await db().query(
      `UPDATE accounts SET lifecycle = 'archived', archived_at = now()
        WHERE id = $1`,
      [archivedId],
    );
    // The pre-check read the account before the archive committed.
    const stale: ForecastReferenceSources = {
      ...references(),
      accounts: {
        findByIdForOwner: (id: string, owner: string) =>
          Promise.resolve(
            id === archivedId && owner === ownerId ? archived : null,
          ),
      },
    };
    const id = occurrence('2027-08-05');
    const before = await ledger();
    const resolutionsBefore = await count('forecast_occurrence_resolutions');
    await expect(
      new ConfirmForecastOccurrenceUseCase(
        locator(),
        resolutions(),
        stale,
        calendar,
        clock,
        uuids,
      ).execute(command(id, { accountId: archivedId })),
    ).rejects.toThrow(InvalidForecastRealizationReferenceError);
    expect(await ledger()).toEqual(before);
    expect(await count('transactions', `account_id = '${archivedId}'`)).toBe(0);
    expect(await count('forecast_occurrence_resolutions')).toBe(
      resolutionsBefore,
    );
    expect(await projectedIds()).toContain(id);
  });

  it('lets the retention eliminate an undone realization, never a standing one (M1)', async () => {
    const undoneId = occurrence('2027-06-05');
    const confirmed = await confirmer().execute(command(undoneId));
    const undoneEntry = confirmed.resolution?.transactionId ?? '';
    await new UndoForecastOccurrenceRealizationUseCase(
      resolutions(),
      clock,
      uuids,
      locator(),
    ).execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId: undoneId,
    });
    // A standing realization forced into the trash behind the API's back.
    const standing = await confirmer().execute(
      command(occurrence('2027-07-05')),
    );
    const standingEntry = standing.resolution?.transactionId ?? '';
    await db().query(
      `UPDATE transactions
          SET lifecycle = 'trashed', trashed_at = $2, version = version + 1
        WHERE id = $1`,
      [standingEntry, now],
    );

    const trash = new PrismaTrashEliminationRepository(prisma());
    const expired = (
      await trash.findExpiredTrash(new Date(now.getTime() + 1), 100)
    ).map((item) => item.id);
    expect(expired).toContain(undoneEntry);
    expect(expired).not.toContain(standingEntry);

    const transactions = new PrismaTransactionRepository(prisma());
    const eliminator = new TrashEliminator(
      transactions,
      transactions,
      new PrismaTransferRepository(prisma()),
      trash,
      clock,
      uuids,
    );
    await eliminator.eliminateTransaction(undoneEntry, ownerId, ownerId);
    await expect(
      eliminator.eliminateTransaction(standingEntry, ownerId, ownerId),
    ).rejects.toThrow(TransactionRequiresForecastOccurrenceMutationError);
    const rows = await db().query<{ id: string; eliminated: boolean }>(
      `SELECT id, eliminated_at IS NOT NULL AS eliminated
         FROM transactions WHERE id = ANY($1::uuid[])`,
      [[undoneEntry, standingEntry]],
    );
    expect(
      Object.fromEntries(rows.rows.map((row) => [row.id, row.eliminated])),
    ).toEqual({ [standingEntry]: false, [undoneEntry]: true });
    // The undone resolution keeps its link to the eliminated entry.
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `transaction_id = '${undoneEntry}' AND undone_at IS NOT NULL`,
      ),
    ).toBe(1);
  });

  it('realizes a future event: it leaves the projection and the active list and cannot change on its own', async () => {
    const id = encodeEventOccurrenceId(eventId);
    expect(await projectedIds()).toContain(id);
    const view = await confirmer().execute(
      command(id, { amount: '310.00', occurredOn: '2026-11-30' }),
    );
    expect(view.state).toBe('confirmed');
    const entry = await db().query<{ kind: string; time_zone: string }>(
      'SELECT kind, time_zone FROM transactions WHERE id = $1',
      [view.resolution?.transactionId],
    );
    expect(entry.rows[0]).toEqual({
      kind: 'income',
      time_zone: 'America/Sao_Paulo',
    });
    expect(await projectedIds()).not.toContain(id);
    const lists = new ListForecastEventsUseCase(events(), clock, resolutions());
    expect(
      (await lists.execute(ownerId, 'active')).map((item) => item.event.id),
    ).not.toContain(eventId);
    expect(
      (await lists.execute(ownerId, 'realized')).map((item) => [
        item.event.id,
        item.realizedTransactionId,
      ]),
    ).toEqual([[eventId, view.resolution?.transactionId]]);
    const stored = await events().findByIdForOwner(eventId, ownerId);
    await expect(
      new ChangeForecastEventLifecycleUseCase(events(), clock, uuids).execute({
        action: 'archive',
        actorId: ownerId,
        eventId,
        expectedVersion: stored?.version ?? 0,
      }),
    ).rejects.toThrow(ForecastOccurrenceAlreadyResolvedError);
  });

  it('enforces one active resolution per rule date in the database itself', async () => {
    const row = await db().query<{ transaction_id: string }>(
      `SELECT transaction_id FROM forecast_occurrence_resolutions
        WHERE rule_id = $1 AND scheduled_on = '2026-12-05'`,
      [ruleId],
    );
    await expect(
      db().query(
        `INSERT INTO forecast_occurrence_resolutions
           (id, owner_id, source, rule_id, rule_version, scheduled_on, state,
            transaction_id, projected_snapshot, created_at, version)
         VALUES ($1, $2, 'recurrence', $3, 1, '2026-12-05', 'confirmed',
                 $4, '{}'::jsonb, now(), 1)`,
        [randomUUID(), ownerId, ruleId, row.rows[0]?.transaction_id],
      ),
    ).rejects.toThrow(/unique/iu);
    // The active key is rule + date: another version of the same date is
    // the same occurrence (INV-021).
    await expect(
      db().query(
        `INSERT INTO forecast_occurrence_resolutions
           (id, owner_id, source, rule_id, rule_version, scheduled_on, state,
            transaction_id, projected_snapshot, created_at, version)
         VALUES ($1, $2, 'recurrence', $3, 2, '2026-12-05', 'confirmed',
                 $4, '{}'::jsonb, now(), 1)`,
        [randomUUID(), ownerId, ruleId, row.rows[0]?.transaction_id],
      ),
    ).rejects.toThrow(/forecast_occurrence_resolutions_active_rule_key/u);
    await expect(
      db().query(
        `INSERT INTO forecast_occurrence_resolutions
           (id, owner_id, source, rule_id, rule_version, scheduled_on, state,
            transaction_id, projected_snapshot, created_at, version)
         VALUES ($1, $2, 'recurrence', $3, 1, '2027-05-05', 'confirmed',
                 NULL, '{}'::jsonb, now(), 1)`,
        [randomUUID(), ownerId, ruleId],
      ),
    ).rejects.toThrow(/forecast_occurrence_resolutions_transaction_check/u);
  });

  it('stores the subscription marker of the confirmed version on the transaction (US-069)', async () => {
    const created = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '39.90',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Streaming',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-12-01',
      subscription: true,
    });
    expect(created.rule.latest.subscription).toBe(true);
    expect(
      (await rules().findByIdForOwner(created.rule.id, ownerId))?.latest
        .subscription,
    ).toBe(true);
    await confirmer().execute(
      command(`r.${created.rule.id}.1.2026-12-01`, { amount: '39.90' }),
    );
    const marked = await db().query<{ is_subscription: boolean }>(
      `SELECT t.is_subscription FROM transactions t
         JOIN forecast_occurrence_resolutions r ON r.transaction_id = t.id
        WHERE r.rule_id = $1`,
      [created.rule.id],
    );
    expect(marked.rows.map((row) => row.is_subscription)).toEqual([true]);
    // Realizations of an unmarked rule stay unmarked.
    const plain = await db().query<{ is_subscription: boolean }>(
      `SELECT DISTINCT t.is_subscription FROM transactions t
         JOIN forecast_occurrence_resolutions r ON r.transaction_id = t.id
        WHERE r.rule_id = $1`,
      [ruleId],
    );
    expect(plain.rows.map((row) => row.is_subscription)).toEqual([false]);
  });

  it('stores the marker read under the lock, not the one read before it (US-069)', async () => {
    const created = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '19.90',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Música',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-12-01',
      subscription: true,
    });
    // A form read before the transaction that still carries no marker.
    class StaleLocator extends ForecastOccurrenceLocator {
      public override async locate(
        ...args: Parameters<ForecastOccurrenceLocator['locate']>
      ): ReturnType<ForecastOccurrenceLocator['locate']> {
        const located = await super.locate(...args);
        return located === null ? null : { ...located, subscription: false };
      }
    }
    await new ConfirmForecastOccurrenceUseCase(
      new StaleLocator(rules(), events()),
      resolutions(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute(
      command(`r.${created.rule.id}.1.2026-12-01`, { amount: '19.90' }),
    );
    const marked = await db().query<{ is_subscription: boolean }>(
      `SELECT t.is_subscription FROM transactions t
         JOIN forecast_occurrence_resolutions r ON r.transaction_id = t.id
        WHERE r.rule_id = $1`,
      [created.rule.id],
    );
    expect(marked.rows.map((row) => row.is_subscription)).toEqual([true]);
  });
});

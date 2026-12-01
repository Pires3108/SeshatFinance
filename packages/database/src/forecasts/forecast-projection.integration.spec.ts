import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CreateRecurrenceRuleUseCase,
  ForecastCalendar,
  GetOwnedAccountBalanceUseCase,
  ListForecastOccurrencesUseCase,
  RecurrenceForecastSource,
} from '@seshat/application';
import {
  Account,
  AccountType,
  CivilDate,
  Currency,
  FinancialAuditEvent,
  Money,
  RecurrenceRule,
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
import { PrismaRecurrenceRuleRepository } from './prisma-recurrence-rule-repository.js';

const ownerId = '33333333-3333-4333-8333-333333333333';
const otherOwnerId = '22222222-2222-4222-8222-222222222222';
const accountId = '44444444-4444-4444-8444-444444444444';
const brl = Currency.create('BRL', 2);
// 2026-11-30 12:00 in São Paulo.
const now = new Date('2026-11-30T15:00:00.000Z');
const clock = { now: (): Date => now };
const calendar = new ForecastCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);

type Ledger = Readonly<{
  initialMinorUnits: string;
  transactionCount: number;
  transactionMinorUnits: string;
}>;

/**
 * INV-020 (first half) in PostgreSQL: projecting a recurrence reads rules
 * only. The account balance, read by independent SQL, stays the same and no
 * transaction row appears; reprocessing returns the same occurrences.
 */
describe('forecast projection in PostgreSQL (US-060, INV-020, ADR-045)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;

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

  async function ledger(): Promise<Ledger> {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    const result = await sql.query<{
      initial: string;
      count: string;
      total: string;
    }>(
      `SELECT a.initial_balance_minor_units::text AS initial,
              COUNT(t.id)::text AS count,
              COALESCE(SUM(t.amount_minor_units), 0)::text AS total
         FROM accounts a
         LEFT JOIN transactions t ON t.account_id = a.id
        WHERE a.id = $1
        GROUP BY a.id`,
      [accountId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('Account row is missing.');
    return {
      initialMinorUnits: row.initial,
      transactionCount: Number(row.count),
      transactionMinorUnits: row.total,
    };
  }

  /** Row counts of every realized ledger a projection must never touch. */
  async function rowCounts(): Promise<Record<string, number>> {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    const result = await sql.query<{
      transactions: string;
      transfers: string;
      invoices: string;
      settlements: string;
      budgets: string;
      audits: string;
    }>(
      `SELECT (SELECT COUNT(*) FROM transactions)::text AS transactions,
              (SELECT COUNT(*) FROM transfers)::text AS transfers,
              (SELECT COUNT(*) FROM card_invoices)::text AS invoices,
              (SELECT COUNT(*) FROM invoice_settlements)::text AS settlements,
              (SELECT COUNT(*) FROM budgets)::text AS budgets,
              (SELECT COUNT(*) FROM financial_audit_events)::text AS audits`,
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('Count row is missing.');
    return Object.fromEntries(
      Object.entries(row).map(([table, count]) => [table, Number(count)]),
    );
  }

  async function balance(): Promise<string> {
    return (
      await new GetOwnedAccountBalanceUseCase(
        new PrismaAccountRepository(prisma()),
        new PrismaTransactionRepository(prisma()),
      ).execute(accountId, ownerId)
    ).toDecimal();
  }

  it('shows a 50,00 BRL recurrence only in the projection and never in the balance', async () => {
    const ledgerBefore = await ledger();
    const balanceBefore = await balance();
    expect(ledgerBefore).toEqual({
      initialMinorUnits: '100000',
      transactionCount: 0,
      transactionMinorUnits: '0',
    });
    expect(balanceBefore).toBe('1000.00');

    const rules = new PrismaRecurrenceRuleRepository(prisma());
    const created = await new CreateRecurrenceRuleUseCase(
      rules,
      {
        accounts: new PrismaAccountRepository(prisma()),
        categories: new PrismaCategoryRepository(prisma()),
        costCenters: new PrismaCostCenterRepository(prisma()),
        counterparties: new PrismaCounterpartyRepository(prisma()),
      },
      calendar,
      clock,
      { generate: (): string => randomUUID() },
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

    // Snapshot after the rule exists: its creation audit is expected, the
    // projection read must add nothing anywhere.
    const countsBefore = await rowCounts();
    expect(countsBefore.transactions).toBe(0);
    const list = new ListForecastOccurrencesUseCase(
      [new RecurrenceForecastSource(rules)],
      calendar,
    );
    const first = await list.execute({ actorId: ownerId });
    const second = await list.execute({ actorId: ownerId });

    expect(first.occurrences).toHaveLength(12);
    expect(first.occurrences[0]).toMatchObject({
      accountId,
      id: `r.${created.rule.id}.1.2026-12-05`,
      ruleId: created.rule.id,
    });
    expect(first.occurrences[0]?.amount.toDecimal()).toBe('50.00');
    expect(first.horizon.toExclusive.toString()).toBe('2027-11-30');
    expect(first.totals.map((total) => total.expense.toDecimal())).toEqual([
      '600.00',
    ]);

    // Reprocessing is a deterministic recalculation: each occurrence once.
    expect(second).toEqual(first);
    expect(new Set(first.occurrences.map((item) => item.id)).size).toBe(12);

    // INV-020: the balance and the ledger are untouched.
    expect(await ledger()).toEqual(ledgerBefore);
    expect(await rowCounts()).toEqual(countsBefore);
    expect(await balance()).toBe(balanceBefore);
  });

  it('reads only rules that can project into the window, never truncated', async () => {
    const repository = new PrismaRecurrenceRuleRepository(prisma());
    const make = (id: string, startOn: string): RecurrenceRule =>
      RecurrenceRule.create({
        createdAt: now,
        id,
        ownerId: otherOwnerId,
        startOn: CivilDate.parse(startOn),
        terms: {
          accountId: null,
          amount: Money.fromDecimal('10.00', brl),
          categoryId: null,
          costCenterId: null,
          counterpartyId: null,
          counterpartyName: null,
          customUnit: null,
          description: 'Regra',
          endOn: null,
          frequency: 'monthly',
          intervalCount: 1,
          kind: 'expense',
          mandatory: false,
          missingDayPolicy: 'last-valid-day',
          occurrenceCount: null,
          subcategoryId: null,
        },
        timeZone: 'America/Sao_Paulo',
      });
    const ids = {
      active: 'a0000000-0000-4000-8000-000000000001',
      endedBefore: 'a0000000-0000-4000-8000-000000000002',
      endedInside: 'a0000000-0000-4000-8000-000000000003',
      later: 'a0000000-0000-4000-8000-000000000004',
      trashed: 'a0000000-0000-4000-8000-000000000005',
    };
    const rules = [
      make(ids.active, '2026-01-10'),
      make(ids.endedBefore, '2026-01-10'),
      make(ids.endedInside, '2026-01-10'),
      make(ids.later, '2027-06-01'),
      make(ids.trashed, '2026-01-10'),
    ];
    rules[1]?.end(CivilDate.parse('2026-12-31'), now);
    rules[2]?.end(CivilDate.parse('2027-01-01'), now);
    rules[4]?.trash(now);
    for (const rule of rules) {
      await repository.insertAtomically(
        {
          key: randomUUID(),
          operation: 'recurrence-rule.create',
          ownerId: otherOwnerId,
          payload: { id: rule.id },
          requestedAt: now,
        },
        {
          auditEvent: FinancialAuditEvent.create({
            action: 'created',
            actorId: otherOwnerId,
            id: randomUUID(),
            occurredAt: now,
            ownerId: otherOwnerId,
            resourceId: rule.id,
            resourceType: 'recurrence-rule',
          }),
          rule,
        },
        () => '{}',
      );
    }
    const found = await repository.listForProjection(otherOwnerId, {
      from: CivilDate.parse('2027-01-01'),
      toExclusive: CivilDate.parse('2027-06-01'),
    });
    expect(found.map((rule) => rule.id).sort()).toEqual(
      [ids.active, ids.endedInside].sort(),
    );
    const owned = await repository.listForProjection(ownerId, {
      from: CivilDate.parse('2027-01-01'),
      toExclusive: CivilDate.parse('2027-06-01'),
    });
    expect(owned.every((rule) => rule.ownerId === ownerId)).toBe(true);
  });
});

import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ChangeRecurrenceRuleLifecycleUseCase,
  CreateRecurrenceRuleUseCase,
  ForecastCalendar,
  GetOwnedAccountBalanceUseCase,
  GetRecurrenceRuleUseCase,
  InvalidRecurrenceReferenceError,
  ListRecurrenceRulesUseCase,
  PauseRecurrenceRuleUseCase,
  RecurrenceRuleNotFoundError,
  RecurrenceRuleVersionConflictError,
  ReviseRecurrenceRuleUseCase,
  type CreateRecurrenceRuleCommand,
  type RecurrenceReferenceSources,
} from '@seshat/application';
import {
  Account,
  AccountType,
  Category,
  Counterparty,
  Currency,
  FinancialAuditEvent,
  Money,
  occurrencesOf,
  CivilDate,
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
const otherId = '22222222-2222-4222-8222-222222222222';
const accountId = '44444444-4444-4444-8444-444444444444';
const otherAccountId = '55555555-5555-4555-8555-555555555555';
const categoryId = '66666666-6666-4666-8666-666666666666';
const counterpartyId = '77777777-7777-4777-8777-777777777777';
const otherCounterpartyId = '88888888-8888-4888-8888-888888888888';
const brl = Currency.create('BRL', 2);
// 2026-11-30 in São Paulo.
const now = new Date('2026-11-30T15:00:00.000Z');
const clock = { now: (): Date => now };
const identifiers = { generate: (): string => randomUUID() };
const calendar = new ForecastCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);

const command = (
  overrides: Partial<CreateRecurrenceRuleCommand> = {},
): CreateRecurrenceRuleCommand => ({
  accountId,
  actorId: ownerId,
  amount: '1500.00',
  categoryId,
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Aluguel',
  frequency: 'monthly',
  idempotencyKey: randomUUID(),
  kind: 'expense',
  mandatory: true,
  startOn: '2026-12-31',
  ...overrides,
});

describe('recurrence rules in PostgreSQL (US-059, RF-036, ADR-045)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;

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
    const accounts = new PrismaAccountRepository(client);
    for (const [id, owner] of [
      [accountId, ownerId],
      [otherAccountId, otherId],
    ] as const) {
      await accounts.insert(
        Account.create({
          color: null,
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
          description: null,
          icon: null,
          id,
          initialBalance: Money.fromDecimal('10000.00', brl),
          institution: null,
          name: 'Conta corrente',
          ownerId: owner,
          type: AccountType.create('checking-account'),
        }),
        FinancialAuditEvent.create({
          action: 'created',
          actorId: owner,
          id: randomUUID(),
          occurredAt: new Date('2026-01-01T12:00:00.000Z'),
          ownerId: owner,
          resourceId: id,
          resourceType: 'account',
        }),
      );
    }
    await new PrismaCategoryRepository(client).insert(
      Category.create({
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        id: categoryId,
        name: 'Moradia',
        ownerId,
        parentCategoryId: null,
      }),
    );
    const counterparties = new PrismaCounterpartyRepository(client);
    for (const [id, owner] of [
      [counterpartyId, ownerId],
      [otherCounterpartyId, otherId],
    ] as const) {
      await counterparties.insert(
        Counterparty.create({
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
          document: null,
          email: null,
          id,
          name: 'Locador',
          notes: null,
          ownerId: owner,
          phone: null,
          type: 'person',
        }),
      );
    }
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  const repository = (): PrismaRecurrenceRuleRepository =>
    new PrismaRecurrenceRuleRepository(prisma());

  function references(): RecurrenceReferenceSources {
    return {
      accounts: new PrismaAccountRepository(prisma()),
      categories: new PrismaCategoryRepository(prisma()),
      costCenters: new PrismaCostCenterRepository(prisma()),
      counterparties: new PrismaCounterpartyRepository(prisma()),
    };
  }

  function create(): CreateRecurrenceRuleUseCase {
    return new CreateRecurrenceRuleUseCase(
      repository(),
      references(),
      calendar,
      clock,
      identifiers,
    );
  }

  async function balance(): Promise<string> {
    const accounts = new PrismaAccountRepository(prisma());
    return (
      await new GetOwnedAccountBalanceUseCase(
        accounts,
        new PrismaTransactionRepository(prisma()),
      ).execute(accountId, ownerId)
    ).toDecimal();
  }

  it('persists a rule and version 1, replays the key, audits it and leaves the balance unchanged (INV-020)', async () => {
    const before = await balance();
    const transactionsBefore = await prisma().transaction.count();
    const input = command();
    const created = await create().execute(input);
    const replayed = await create().execute(input);
    expect(replayed.rule.id).toBe(created.rule.id);

    const stored = await repository().findByIdForOwner(
      created.rule.id,
      ownerId,
    );
    expect(stored?.toSnapshot()).toEqual(created.rule.toSnapshot());
    expect(stored?.timeZone).toBe('America/Sao_Paulo');
    expect(stored?.latest).toMatchObject({
      accountId,
      amount: { amount: '1500.00' },
      categoryId,
      effectiveFrom: '2026-12-31',
      number: 1,
    });
    expect(
      await prisma().recurrenceRuleVersion.count({
        where: { ruleId: created.rule.id },
      }),
    ).toBe(1);
    expect(
      await prisma().financialAuditEvent.count({
        where: { resourceId: created.rule.id, resourceType: 'recurrence_rule' },
      }),
    ).toBe(1);
    expect(await balance()).toBe(before);
    expect(await prisma().transaction.count()).toBe(transactionsBefore);
  });

  it('increments the version on revise and pause and refuses a stale version', async () => {
    const created = (await create().execute(command())).rule;
    const revise = new ReviseRecurrenceRuleUseCase(
      repository(),
      references(),
      calendar,
      clock,
      identifiers,
    );
    const revised = await revise.execute({
      actorId: ownerId,
      amount: '1650.00',
      effectiveFrom: '2027-03-01',
      expectedVersion: 1,
      ruleId: created.id,
    });
    expect(revised.rule.version).toBe(2);
    await new PauseRecurrenceRuleUseCase(
      repository(),
      calendar,
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      expectedVersion: 2,
      from: '2027-06-01',
      ruleId: created.id,
    });
    const stored = await repository().findByIdForOwner(created.id, ownerId);
    expect(stored?.version).toBe(3);
    expect(
      stored?.versions.map((item) => [
        item.number,
        item.effectiveFrom,
        item.status,
        item.amount.amount,
      ]),
    ).toEqual([
      [1, '2026-12-31', 'active', '1500.00'],
      [2, '2027-03-01', 'active', '1650.00'],
      [3, '2027-06-01', 'paused', '1650.00'],
    ]);
    if (stored === null) throw new Error('Missing rule.');
    expect(
      occurrencesOf(stored, {
        from: CivilDate.parse('2026-12-01'),
        toExclusive: CivilDate.parse('2027-12-01'),
      }).map(String),
    ).toEqual([
      '2026-12-31',
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
      '2027-05-31',
    ]);
    await expect(
      revise.execute({
        actorId: ownerId,
        effectiveFrom: '2027-07-01',
        expectedVersion: 2,
        ruleId: created.id,
      }),
    ).rejects.toThrow(RecurrenceRuleVersionConflictError);
    await expect(
      repository().saveAtomically(created.id, ownerId, 2, (rule) => {
        throw new Error(`unreachable ${rule.id}`);
      }),
    ).rejects.toThrow(RecurrenceRuleVersionConflictError);
  });

  it('serializes concurrent writes with the same expected version', async () => {
    const created = (await create().execute(command())).rule;
    const pause = (from: string): Promise<unknown> =>
      new ReviseRecurrenceRuleUseCase(
        repository(),
        references(),
        calendar,
        clock,
        identifiers,
      ).execute({
        actorId: ownerId,
        effectiveFrom: from,
        expectedVersion: 1,
        ruleId: created.id,
      });
    const results = await Promise.allSettled([
      pause('2027-02-01'),
      pause('2027-03-01'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(RecurrenceRuleVersionConflictError);
    expect(
      await prisma().recurrenceRuleVersion.count({
        where: { ruleId: created.id },
      }),
    ).toBe(2);
  });

  it('ends, trashes and restores with an audit per transition', async () => {
    const created = (await create().execute(command({ startOn: '2026-11-01' })))
      .rule;
    const lifecycle = new ChangeRecurrenceRuleLifecycleUseCase(
      repository(),
      calendar,
      clock,
      identifiers,
    );
    await lifecycle.execute({
      action: 'end',
      actorId: ownerId,
      expectedVersion: 1,
      ruleId: created.id,
    });
    await lifecycle.execute({
      action: 'trash',
      actorId: ownerId,
      expectedVersion: 2,
      ruleId: created.id,
    });
    const restored = await lifecycle.execute({
      action: 'restore',
      actorId: ownerId,
      expectedVersion: 3,
      ruleId: created.id,
    });
    expect(restored.rule.lifecycle).toBe('ended');
    expect(restored.rule.endedOn?.toString()).toBe('2026-11-30');
    await lifecycle.execute({
      action: 'trash',
      actorId: ownerId,
      expectedVersion: 4,
      ruleId: created.id,
    });
    const ids = async (
      lifecycleFilter?: 'active' | 'ended' | 'trashed',
    ): Promise<string[]> =>
      (await repository().listForOwner(ownerId, lifecycleFilter)).map(
        (rule) => rule.id,
      );
    expect(await ids()).not.toContain(created.id);
    expect(await ids('trashed')).toContain(created.id);
    expect(await ids('active')).not.toContain(created.id);
    const actions = await prisma().financialAuditEvent.findMany({
      orderBy: { occurredAt: 'asc' },
      select: { action: true },
      where: { resourceId: created.id },
    });
    expect(actions.map((item) => item.action)).toEqual([
      'created',
      'closed',
      'moved_to_trash',
      'restored_from_trash',
      'moved_to_trash',
    ]);
  });

  it('isolates owners and refuses references of another holder', async () => {
    const created = (await create().execute(command())).rule;
    expect(await repository().findByIdForOwner(created.id, otherId)).toBeNull();
    expect(
      (
        await new ListRecurrenceRulesUseCase(repository(), calendar).execute(
          otherId,
        )
      ).length,
    ).toBe(0);
    await expect(
      new GetRecurrenceRuleUseCase(repository(), calendar).execute({
        actorId: otherId,
        ruleId: created.id,
      }),
    ).rejects.toThrow(RecurrenceRuleNotFoundError);
    expect(
      await repository().saveAtomically(created.id, otherId, 1, (rule) => {
        throw new Error(`unreachable ${rule.id}`);
      }),
    ).toBeNull();
    await expect(
      create().execute(command({ accountId: otherAccountId })),
    ).rejects.toThrow(InvalidRecurrenceReferenceError);
  });

  it('keeps an owned counterparty and turns a foreign key violation into an unavailable reference', async () => {
    const created = (await create().execute(command({ counterpartyId }))).rule;
    expect(
      (await repository().findByIdForOwner(created.id, ownerId))?.latest
        .counterpartyId,
    ).toBe(counterpartyId);
    await expect(
      create().execute(command({ counterpartyId: otherCounterpartyId })),
    ).rejects.toThrow(InvalidRecurrenceReferenceError);
    // Bypassing the use case, the composite foreign key still refuses it.
    await expect(
      repository().saveAtomically(created.id, ownerId, 1, (rule) => {
        rule.revise(
          CivilDate.parse('2027-02-01'),
          { ...rule.latestTerms(), counterpartyId: otherCounterpartyId },
          now,
        );
        return {
          auditEvent: FinancialAuditEvent.create({
            action: 'updated',
            actorId: ownerId,
            id: randomUUID(),
            occurredAt: now,
            ownerId,
            resourceId: rule.id,
            resourceType: 'recurrence-rule',
          }),
          rule,
        };
      }),
    ).rejects.toThrow(InvalidRecurrenceReferenceError);
    expect(
      (await repository().findByIdForOwner(created.id, ownerId))?.version,
    ).toBe(1);
  });

  it('rejects in PostgreSQL what the domain refuses', async () => {
    const created = (await create().execute(command())).rule;
    const insert = (columns: string): Promise<unknown> =>
      prisma().$executeRawUnsafe(`
        INSERT INTO "recurrence_rule_versions" ("rule_id", "owner_id",
          "rule_version", "effective_from", "status", "kind",
          "amount_minor_units", "currency_code", "currency_minor_unit_scale",
          "description", "mandatory", "frequency", "interval_count",
          "custom_unit", "end_on", "occurrence_count", "missing_day_policy",
          "created_at", "account_id")
        VALUES ('${created.id}'::uuid, '${ownerId}'::uuid, ${columns})
      `);
    const valid = {
      account: 'NULL',
      amount: '100',
      count: 'NULL',
      effective: `'2027-02-01'`,
      end: 'NULL',
      frequency: `'monthly'`,
      interval: '1',
      unit: 'NULL',
      version: '9',
    };
    const row = (o: Partial<typeof valid>): string => {
      const v = { ...valid, ...o };
      return `${v.version}, ${v.effective}, 'active', 'expense', ${v.amount},
        'BRL', 2, 'x', true, ${v.frequency}, ${v.interval}, ${v.unit},
        ${v.end}, ${v.count}, 'last-valid-day', now(), ${v.account}`;
    };
    await expect(insert(row({ amount: '0' }))).rejects.toThrow(
      /recurrence_rule_versions_amount_check/u,
    );
    await expect(
      insert(row({ count: '3', end: `'2027-12-31'` })),
    ).rejects.toThrow(/recurrence_rule_versions_limit_check/u);
    await expect(insert(row({ count: '0' }))).rejects.toThrow(
      /recurrence_rule_versions_limit_check/u,
    );
    await expect(insert(row({ interval: '2' }))).rejects.toThrow(
      /recurrence_rule_versions_interval_check/u,
    );
    await expect(
      insert(row({ frequency: `'custom'`, interval: '0', unit: `'day'` })),
    ).rejects.toThrow(/recurrence_rule_versions_interval_check/u);
    await expect(insert(row({ end: `'2026-12-30'` }))).rejects.toThrow(
      /precedes the start date/u,
    );
    await expect(insert(row({ effective: `'2026-12-01'` }))).rejects.toThrow(
      /precedes the start date/u,
    );
    await expect(
      insert(row({ account: `'${otherAccountId}'::uuid` })),
    ).rejects.toThrow(/recurrence_rule_versions_account_fkey/u);
    await expect(
      prisma().$executeRawUnsafe(`
        INSERT INTO "recurrence_rule_versions" ("rule_id", "owner_id",
          "rule_version", "effective_from", "status", "kind",
          "amount_minor_units", "currency_code", "currency_minor_unit_scale",
          "description", "mandatory", "frequency", "interval_count",
          "missing_day_policy", "created_at", "counterparty_id",
          "counterparty_name")
        VALUES ('${created.id}'::uuid, '${ownerId}'::uuid, 9, '2027-02-01',
          'active', 'expense', 100, 'BRL', 2, 'x', true, 'monthly', 1,
          'last-valid-day', now(), '${counterpartyId}'::uuid, 'Locador')
      `),
    ).rejects.toThrow(/recurrence_rule_versions_counterparty_check/u);
    await expect(
      prisma().$executeRawUnsafe(
        `UPDATE "recurrence_rule_versions" SET "description" = 'y'
         WHERE "rule_id" = '${created.id}'::uuid`,
      ),
    ).rejects.toThrow(/append-only/u);
    await expect(
      prisma().$executeRawUnsafe(
        `UPDATE "recurrence_rules" SET "lifecycle" = 'ended'
         WHERE "id" = '${created.id}'::uuid`,
      ),
    ).rejects.toThrow(/recurrence_rules_ended_check/u);
  });
});

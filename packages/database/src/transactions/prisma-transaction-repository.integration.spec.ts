import { readFile } from 'node:fs/promises';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  Account,
  AccountType,
  Currency,
  FinancialAuditEvent,
  Money,
  Transaction,
} from '@seshat/domain';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRepository } from './prisma-transaction-repository.js';

describe('PrismaTransactionRepository', () => {
  let stop: (() => Promise<void>) | undefined;
  let disconnect: (() => Promise<void>) | undefined;
  let accounts: PrismaAccountRepository | undefined;
  let prisma: PrismaClient | undefined;
  let transactions: PrismaTransactionRepository | undefined;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const client = new Client({
      connectionString: container.getConnectionUri(),
    });
    await client.connect();
    for (const path of [
      '../../prisma/migrations/20260920040000_create_accounts/migration.sql',
      '../../prisma/migrations/20261015120000_add_account_agency/migration.sql',
      '../../prisma/migrations/20260920133000_create_transactions/migration.sql',
      '../../prisma/migrations/20260920180000_create_categories/migration.sql',
      '../../prisma/migrations/20260920190000_create_tags/migration.sql',
      '../../prisma/migrations/20260920200000_assign_transaction_tags/migration.sql',
      '../../prisma/migrations/20260920210000_create_cost_centers/migration.sql',
      '../../prisma/migrations/20260921010000_assign_transaction_classifications/migration.sql',
      '../../prisma/migrations/20260921110000_add_transaction_observations/migration.sql',
      '../../prisma/migrations/20260921210000_create_financial_audit_events/migration.sql',
      '../../prisma/migrations/20261112120000_financial_audit_hash_chain/migration.sql',
      '../../prisma/migrations/20261005180000_create_counterparties/migration.sql',
      '../../prisma/migrations/20261021180000_counterparty_lifecycle_and_transaction_reference/migration.sql',
      '../../prisma/migrations/20261020120000_category_catalog_lifecycle/migration.sql',
      '../../prisma/migrations/20261020130000_tag_lifecycle/migration.sql',
      '../../prisma/migrations/20261021120000_cost_center_lifecycle/migration.sql',
      '../../prisma/migrations/20261103010000_transaction_idempotency/migration.sql',
      '../../prisma/migrations/20260919210000_create_user_profiles/migration.sql',
      '../../prisma/migrations/20261109120000_transaction_time_zone/migration.sql',
      '../../prisma/migrations/20261208090000_add_transaction_journal_columns/migration.sql',
      '../../prisma/migrations/20261208120000_add_import_batches_and_staging/migration.sql',
      '../../prisma/migrations/20261209120000_add_import_batch_mapping/migration.sql',
      '../../prisma/migrations/20261210090000_import_preview_confirmation/migration.sql',
      '../../prisma/migrations/20261211090000_import_duplicate_decisions/migration.sql',
      '../../prisma/migrations/20261222120000_import_batch_reversal/migration.sql',
      '../../prisma/migrations/20261222180000_pdf_import_staging/migration.sql',
      '../../prisma/migrations/20261222190000_create_exports/migration.sql',
      '../../prisma/migrations/20261112100000_create_refund_links/migration.sql',
      '../../prisma/migrations/20261112130000_trash_elimination/migration.sql',
    ]) {
      await client.query(
        await readFile(new URL(path, import.meta.url), 'utf8'),
      );
    }
    await client.end();
    const connectedPrisma = createPrismaClient(container.getConnectionUri());
    prisma = connectedPrisma;
    disconnect = async (): Promise<void> => connectedPrisma.$disconnect();
    accounts = new PrismaAccountRepository(connectedPrisma);
    transactions = new PrismaTransactionRepository(connectedPrisma);
  }, 60_000);

  afterAll(async (): Promise<void> => {
    await disconnect?.();
    await stop?.();
  });

  it('round-trips exact amounts and isolates transaction ownership', async () => {
    if (
      accounts === undefined ||
      prisma === undefined ||
      transactions === undefined
    )
      throw new Error('Repositories unavailable.');
    const ownerId = 'b36bfe2a-f319-49a8-aade-2a536ea3af38';
    const account = Account.create({
      color: null,
      createdAt: new Date('2026-09-20T12:00:00.000Z'),
      description: null,
      icon: null,
      id: '7c2c7a54-73fe-49a3-b0ea-19034bf22baf',
      initialBalance: Money.fromDecimal('0', Currency.create('BHD', 3)),
      institution: null,
      name: 'Synthetic account',
      ownerId,
      type: AccountType.create('checking-account'),
    });
    await accounts.insert(account, accountAuditEvent(account));
    const transaction = Transaction.create({
      accountId: account.id,
      amount: Money.fromDecimal(
        '12345678901234567890.125',
        Currency.create('BHD', 3),
      ),
      createdAt: new Date('2026-09-20T13:00:00.000Z'),
      description: 'Synthetic transaction',
      id: '86684068-45d9-4e14-b454-f7e556b867e7',
      kind: 'income',
      occurredAt: new Date('2026-09-20T11:00:00.000Z'),
      ownerId,
    });

    await transactions.insert(
      transaction,
      auditEvent(
        transaction,
        'created',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    );

    expect(
      (
        await transactions.findByIdForOwner(transaction.id, ownerId)
      )?.toSnapshot(),
    ).toEqual(transaction.toSnapshot());
    await expect(
      transactions.listForAccountOwner(account.id, ownerId),
    ).resolves.toHaveLength(1);
    await expect(
      transactions.listForAccountOwner(account.id, ownerId, 'active'),
    ).resolves.toHaveLength(1);
    await expect(
      transactions.listForAccountOwner(account.id, ownerId, 'trashed'),
    ).resolves.toEqual([]);
    await expect(
      transactions.findByIdForOwner(
        transaction.id,
        'e89b6ad0-7838-4a2c-9a21-c775ea78e22a',
      ),
    ).resolves.toBeNull();
    await expect(
      transactions.listForOwnerBetween(
        ownerId,
        new Date('2026-09-20T10:00:00.000Z'),
        new Date('2026-09-20T12:00:00.000Z'),
        'active',
      ),
    ).resolves.toHaveLength(1);
    await expect(
      transactions.listForOwnerBetween(
        ownerId,
        new Date('2026-09-20T10:00:00.000Z'),
        new Date('2026-09-20T11:00:00.000Z'),
      ),
    ).resolves.toEqual([]);
    expect(
      (
        await transactions.listForOwnerBetween(
          ownerId,
          new Date('2026-09-20T11:00:00.000Z'),
          new Date('2026-09-20T11:00:00.001Z'),
          'active',
        )
      ).map((item) => item.id),
    ).toEqual([transaction.id]);
    await expect(
      transactions.listForOwnerBetween(
        'e89b6ad0-7838-4a2c-9a21-c775ea78e22a',
        new Date('2026-09-20T11:00:00.000Z'),
        new Date('2026-09-20T11:00:00.001Z'),
        'active',
      ),
    ).resolves.toEqual([]);

    transaction.updateDetails(
      {
        amount: Money.fromDecimal('42.375', Currency.create('BHD', 3)),
        description: 'Updated synthetic transaction',
        kind: 'expense',
        observations: 'Corrected after statement review',
        occurredAt: new Date('2026-09-21T10:30:00.000Z'),
      },
      new Date('2026-09-21T12:00:00.000Z'),
    );

    await expect(
      transactions.save(
        transaction,
        1,
        auditEvent(
          transaction,
          'updated',
          'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        ),
      ),
    ).resolves.toBe(true);
    const persisted = await transactions.findByIdForOwner(
      transaction.id,
      ownerId,
    );
    expect(persisted?.toSnapshot()).toEqual(transaction.toSnapshot());
    const filteredRange = [
      new Date('2026-09-21T00:00:00.000Z'),
      new Date('2026-09-22T00:00:00.000Z'),
    ] as const;
    expect(
      (
        await transactions.listForOwnerBetween(
          ownerId,
          ...filteredRange,
          'active',
          { accountId: account.id, kind: 'expense', occurredAtOrder: 'desc' },
        )
      ).map((item) => item.id),
    ).toEqual([transaction.id]);
    await expect(
      transactions.listForOwnerBetween(ownerId, ...filteredRange, 'active', {
        accountId: account.id,
        kind: 'income',
      }),
    ).resolves.toEqual([]);
    await expect(
      transactions.listForOwnerBetween(
        'e89b6ad0-7838-4a2c-9a21-c775ea78e22a',
        ...filteredRange,
        'active',
        { accountId: account.id, kind: 'expense' },
      ),
    ).resolves.toEqual([]);
    await expect(prisma.financialAuditEvent.count()).resolves.toBe(3);
    await expect(
      transactions.save(
        transaction,
        1,
        auditEvent(
          transaction,
          'updated',
          'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        ),
      ),
    ).resolves.toBe(false);
    await expect(prisma.financialAuditEvent.count()).resolves.toBe(3);

    const rolledBack = Transaction.create({
      accountId: account.id,
      amount: Money.fromDecimal('1.000', Currency.create('BHD', 3)),
      createdAt: new Date('2026-09-21T13:00:00.000Z'),
      description: null,
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      kind: 'expense',
      occurredAt: new Date('2026-09-21T13:00:00.000Z'),
      ownerId,
    });
    await expect(
      transactions.insert(
        rolledBack,
        auditEvent(
          rolledBack,
          'created',
          'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        ),
      ),
    ).rejects.toThrow();
    await expect(
      transactions.findByIdForOwner(rolledBack.id, ownerId),
    ).resolves.toBeNull();
  });

  it('finds trashed records only when explicitly filtered', async () => {
    if (transactions === undefined) throw new Error('Repository unavailable.');
    const ownerId = 'b36bfe2a-f319-49a8-aade-2a536ea3af38';
    const accountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
    const transactionId = '86684068-45d9-4e14-b454-f7e556b867e7';
    const transaction = await transactions.findByIdForOwner(
      transactionId,
      ownerId,
    );
    if (transaction === null) throw new Error('Transaction unavailable.');
    const expectedVersion = transaction.toSnapshot().version;
    transaction.moveToTrash(new Date('2026-09-21T13:00:00.000Z'));
    await transactions.save(
      transaction,
      expectedVersion,
      auditEvent(
        transaction,
        'moved-to-trash',
        'ffffffff-ffff-4fff-8fff-ffffffffffff',
      ),
    );

    expect(
      (
        await transactions.listForAccountOwner(accountId, ownerId, 'trashed')
      ).map((item) => item.id),
    ).toEqual([transactionId]);
    await expect(
      transactions.listForAccountOwner(accountId, ownerId, 'active'),
    ).resolves.toEqual([]);
    expect(
      (
        await transactions.listForOwnerBetween(
          ownerId,
          new Date('2026-09-21T00:00:00.000Z'),
          new Date('2026-09-22T00:00:00.000Z'),
          'trashed',
        )
      ).map((item) => item.id),
    ).toEqual([transactionId]);
  });

  it('sums exact active and archived effects without loading trashed or foreign records', async () => {
    if (accounts === undefined || transactions === undefined) {
      throw new Error('Repositories unavailable.');
    }
    const ownerId = '11111111-1111-4111-8111-111111111111';
    const accountId = '22222222-2222-4222-8222-222222222222';
    const currency = Currency.create('BHD', 3);
    const account = Account.create({
      color: null,
      createdAt: new Date('2026-09-20T12:00:00.000Z'),
      description: null,
      icon: null,
      id: accountId,
      initialBalance: Money.fromDecimal('0', currency),
      institution: null,
      name: 'Aggregate fixture',
      ownerId,
      type: AccountType.create('checking-account'),
    });
    await accounts.insert(
      account,
      FinancialAuditEvent.create({
        action: 'created',
        actorId: ownerId,
        id: '33333333-3333-4333-8333-333333333333',
        occurredAt: new Date('2026-09-20T12:00:00.000Z'),
        ownerId,
        resourceId: accountId,
        resourceType: 'account',
      }),
    );

    const entries = [
      {
        id: '44444444-4444-4444-8444-444444444444',
        kind: 'income' as const,
        amount: '12345678901234567890.125',
        lifecycle: 'active',
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        kind: 'expense' as const,
        amount: '1.125',
        lifecycle: 'archived',
      },
      {
        id: '66666666-6666-4666-8666-666666666666',
        kind: 'income' as const,
        amount: '500.000',
        lifecycle: 'trashed',
      },
    ];
    const auditIds = [
      '77777777-7777-4777-8777-777777777777',
      '88888888-8888-4888-8888-888888888888',
      '99999999-9999-4999-8999-999999999999',
    ];
    for (const [index, entry] of entries.entries()) {
      const transaction = Transaction.create({
        accountId,
        amount: Money.fromDecimal(entry.amount, currency),
        createdAt: new Date('2026-09-20T13:00:00.000Z'),
        description: null,
        id: entry.id,
        kind: entry.kind,
        occurredAt: new Date('2026-09-20T11:00:00.000Z'),
        ownerId,
      });
      if (entry.lifecycle === 'archived') {
        transaction.archive(new Date('2026-09-20T14:00:00.000Z'));
      }
      if (entry.lifecycle === 'trashed') {
        transaction.moveToTrash(new Date('2026-09-20T14:00:00.000Z'));
      }
      await transactions.insert(
        transaction,
        auditEvent(transaction, 'created', auditIds[index] ?? ''),
      );
    }

    const effects = await transactions.sumBalanceEffectsForAccountOwner(
      accountId,
      ownerId,
    );
    expect(
      effects
        .reduce(
          (balance, effect) => balance.add(effect),
          Money.fromDecimal('0', currency),
        )
        .toDecimal(),
    ).toBe('12345678901234567889.000');
    await expect(
      transactions.sumBalanceEffectsForAccountOwner(
        accountId,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).resolves.toEqual([]);
  });
});

function auditEvent(
  transaction: Transaction,
  action: 'created' | 'updated' | 'moved-to-trash',
  id: string,
): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action,
    actorId: transaction.ownerId,
    id,
    occurredAt: new Date('2026-09-21T13:00:00.000Z'),
    ownerId: transaction.ownerId,
    resourceId: transaction.id,
    resourceType: 'transaction',
  });
}

function accountAuditEvent(accountValue: Account): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action: 'created',
    actorId: accountValue.ownerId,
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    occurredAt: new Date('2026-09-20T12:00:00.000Z'),
    ownerId: accountValue.ownerId,
    resourceId: accountValue.id,
    resourceType: 'account',
  });
}

import { readFile } from 'node:fs/promises';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  Account,
  AccountType,
  Category,
  CostCenter,
  Currency,
  FinancialAuditEvent,
  Money,
  Transaction,
} from '@seshat/domain';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import { PrismaCategoryRepository } from '../classifications/prisma-category-repository.js';
import { PrismaCostCenterRepository } from '../classifications/prisma-cost-center-repository.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionClassificationRepository } from './prisma-transaction-classification-repository.js';
import { PrismaTransactionRepository } from './prisma-transaction-repository.js';

describe('PrismaTransactionClassificationRepository', () => {
  let stop: (() => Promise<void>) | undefined;
  let disconnect: (() => Promise<void>) | undefined;
  let setup:
    | (() => Promise<{
        category: Category;
        child: Category;
        costCenter: CostCenter;
        ownerId: string;
        transaction: Transaction;
      }>)
    | undefined;
  let repository: PrismaTransactionClassificationRepository | undefined;
  let client: ReturnType<typeof createPrismaClient> | undefined;
  let connectionUri: string | undefined;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    connectionUri = container.getConnectionUri();
    const migrationPaths = [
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
      '../../prisma/migrations/20261020120000_category_catalog_lifecycle/migration.sql',
      '../../prisma/migrations/20261020130000_tag_lifecycle/migration.sql',
      '../../prisma/migrations/20261021120000_cost_center_lifecycle/migration.sql',
      '../../prisma/migrations/20261005180000_create_counterparties/migration.sql',
      '../../prisma/migrations/20261021180000_counterparty_lifecycle_and_transaction_reference/migration.sql',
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
      '../../prisma/migrations/20261112130000_trash_elimination/migration.sql',
    ];
    const migrationClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await migrationClient.connect();
    for (const path of migrationPaths) {
      await migrationClient.query(
        await readFile(new URL(path, import.meta.url), 'utf8'),
      );
    }
    await migrationClient.end();
    const prisma = createPrismaClient(container.getConnectionUri());
    client = prisma;
    disconnect = async (): Promise<void> => prisma.$disconnect();
    repository = new PrismaTransactionClassificationRepository(prisma);
    setup = async () => {
      const ownerId = 'b36bfe2a-f319-49a8-aade-2a536ea3af38';
      const currency = Currency.create('BRL', 2);
      const account = Account.create({
        color: null,
        createdAt: new Date('2026-09-21T12:00:00.000Z'),
        description: null,
        icon: null,
        id: '7c2c7a54-73fe-49a3-b0ea-19034bf22baf',
        initialBalance: Money.fromDecimal('0.00', currency),
        institution: null,
        name: 'Conta',
        ownerId,
        type: AccountType.create('checking-account'),
      });
      const transaction = Transaction.create({
        accountId: account.id,
        amount: Money.fromDecimal('10.00', currency),
        createdAt: new Date('2026-09-21T12:01:00.000Z'),
        description: null,
        id: 'f0ee8a15-69d3-45ca-a172-5f2512ed9fd1',
        kind: 'expense',
        occurredAt: new Date('2026-09-21T11:00:00.000Z'),
        ownerId,
      });
      const category = Category.create({
        createdAt: new Date('2026-09-21T12:02:00.000Z'),
        id: '79a44112-9757-4230-8065-0bfd0e078355',
        name: 'Moradia',
        ownerId,
        parentCategoryId: null,
      });
      const child = Category.create({
        createdAt: new Date('2026-09-21T12:03:00.000Z'),
        id: '2359023e-2ed7-45d0-a536-cb961abe3406',
        name: 'Aluguel',
        ownerId,
        parentCategoryId: category.id,
      });
      const costCenter = CostCenter.create({
        createdAt: new Date('2026-09-21T12:04:00.000Z'),
        id: 'c183a45f-379e-42ea-b94c-eb91b97e075c',
        name: 'Casa',
        ownerId,
      });
      await new PrismaAccountRepository(prisma).insert(
        account,
        accountAuditEvent(account),
      );
      await new PrismaTransactionRepository(prisma).insert(
        transaction,
        auditEvent(transaction),
      );
      await new PrismaCategoryRepository(prisma).insert(category);
      await new PrismaCategoryRepository(prisma).insert(child);
      await new PrismaCostCenterRepository(prisma).insert(costCenter);
      return { category, child, costCenter, ownerId, transaction };
    };
  }, 60_000);

  afterAll(async (): Promise<void> => {
    await disconnect?.();
    await stop?.();
  });

  it('replaces an owned classification selection atomically', async () => {
    if (
      repository === undefined ||
      setup === undefined ||
      client === undefined
    ) {
      throw new Error('Repository was not initialized.');
    }
    const { category, child, costCenter, ownerId, transaction } = await setup();
    const selection = {
      categoryId: category.id,
      costCenterId: costCenter.id,
      subcategoryId: child.id,
    };

    const updateAudit = updatedAuditEvent(transaction);
    await expect(
      repository.replaceForOwner(
        transaction.id,
        ownerId,
        selection,
        updateAudit,
      ),
    ).resolves.toBe('updated');
    await expect(
      repository.getForOwner(transaction.id, ownerId),
    ).resolves.toEqual(selection);
    const afterClassification = await client.transaction.findUnique({
      where: { id: transaction.id },
      select: { version: true },
    });
    expect(afterClassification?.version).toBe(2);
    await expect(
      client.transactionRevision.count({
        where: { transactionId: transaction.id },
      }),
    ).resolves.toBe(1);
    await expect(client.financialAuditEvent.count()).resolves.toBe(3);
    await expect(
      new PrismaCostCenterRepository(client).deleteUnlinked(
        costCenter.id,
        ownerId,
        1,
      ),
    ).resolves.toBe('linked');
    const timeline = new PrismaTransactionRepository(client);
    const from = new Date('2026-09-21T00:00:00.000Z');
    const to = new Date('2026-09-22T00:00:00.000Z');
    await expect(
      timeline.listForOwnerBetween(ownerId, from, to, 'active', {
        costCenterId: costCenter.id,
      }),
    ).resolves.toHaveLength(1);
    await expect(
      timeline.listForOwnerBetween(
        'e89b6ad0-7838-4a2c-9a21-c775ea78e22a',
        from,
        to,
        'active',
        { costCenterId: costCenter.id },
      ),
    ).resolves.toEqual([]);
    const foreignCenter = CostCenter.create({
      createdAt: new Date('2026-09-21T12:05:00.000Z'),
      id: 'df606b35-4530-4945-86aa-6f1864254c77',
      name: 'Foreign',
      ownerId: 'e89b6ad0-7838-4a2c-9a21-c775ea78e22a',
    });
    await new PrismaCostCenterRepository(client).insert(foreignCenter);
    await expect(
      repository.replaceForOwner(
        transaction.id,
        ownerId,
        {
          categoryId: null,
          costCenterId: foreignCenter.id,
          subcategoryId: null,
        },
        updatedAuditEvent(transaction),
      ),
    ).resolves.toBe('cost-center-not-found');
    await expect(
      repository.getForOwner(transaction.id, ownerId),
    ).resolves.toEqual(selection);

    await expect(
      repository.replaceForOwner(
        transaction.id,
        ownerId,
        selection,
        updatedAuditEvent(transaction),
      ),
    ).resolves.toBe('unchanged');
    await expect(client.financialAuditEvent.count()).resolves.toBe(3);

    await expect(
      repository.replaceForOwner(
        transaction.id,
        ownerId,
        { categoryId: null, costCenterId: null, subcategoryId: null },
        updateAudit,
      ),
    ).rejects.toThrow();
    await expect(
      repository.getForOwner(transaction.id, ownerId),
    ).resolves.toEqual(selection);

    if (connectionUri === undefined)
      throw new Error('Database URI was not initialized.');
    const blocker = new Client({ connectionString: connectionUri });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT id FROM categories WHERE id = $1 FOR UPDATE',
        [category.id],
      );
      category.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
      const archive = new PrismaCategoryRepository(client).save(category, 1);
      await waitForAnotherAdvisoryLock(blocker);
      const link = repository.replaceForOwner(
        transaction.id,
        ownerId,
        { categoryId: category.id, costCenterId: null, subcategoryId: null },
        updatedAuditEvent(transaction),
      );
      await blocker.query('COMMIT');
      await expect(archive).resolves.toBe(true);
      await expect(link).resolves.toBe('category-not-found');
      await expect(
        repository.getForOwner(transaction.id, ownerId),
      ).resolves.toEqual(selection);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }

    const candidate = CostCenter.create({
      createdAt: new Date('2026-09-21T12:05:00.000Z'),
      id: '6e37a64d-09a0-4b05-9209-e47cdf860ffa',
      name: 'Novo centro',
      ownerId,
    });
    const centers = new PrismaCostCenterRepository(client);
    await centers.insert(candidate);
    const costCenterBlocker = new Client({ connectionString: connectionUri });
    await costCenterBlocker.connect();
    try {
      await costCenterBlocker.query('BEGIN');
      await costCenterBlocker.query(
        'SELECT id FROM cost_centers WHERE id = $1 FOR UPDATE',
        [candidate.id],
      );
      candidate.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
      const archive = centers.save(candidate, 1);
      await waitForAnotherAdvisoryLock(costCenterBlocker);
      const link = repository.replaceForOwner(
        transaction.id,
        ownerId,
        { categoryId: null, costCenterId: candidate.id, subcategoryId: null },
        updatedAuditEvent(transaction),
      );
      await costCenterBlocker.query('COMMIT');
      await expect(archive).resolves.toBe(true);
      await expect(link).resolves.toBe('cost-center-not-found');
      await expect(
        repository.getForOwner(transaction.id, ownerId),
      ).resolves.toEqual(selection);
      const persisted = await client.transaction.findUniqueOrThrow({
        where: { id: transaction.id },
      });
      expect(persisted.amountMinorUnits.toString()).toBe('1000');
    } finally {
      await costCenterBlocker.query('ROLLBACK');
      await costCenterBlocker.end();
    }
    costCenter.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
    await expect(centers.save(costCenter, 1)).resolves.toBe(true);
    await expect(
      timeline.listForOwnerBetween(ownerId, from, to, 'active', {
        costCenterId: costCenter.id,
      }),
    ).resolves.toHaveLength(1);
  });
});

async function waitForAnotherAdvisoryLock(client: Client): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()",
    );
    if (Number(result.rows[0]?.count) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Concurrent archive did not acquire its advisory lock.');
}

function auditEvent(transaction: Transaction): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action: 'created',
    actorId: transaction.ownerId,
    id: crypto.randomUUID(),
    occurredAt: new Date('2026-09-21T12:01:00.000Z'),
    ownerId: transaction.ownerId,
    resourceId: transaction.id,
    resourceType: 'transaction',
  });
}

function updatedAuditEvent(transaction: Transaction): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action: 'updated',
    actorId: transaction.ownerId,
    id: crypto.randomUUID(),
    occurredAt: new Date('2026-09-21T12:05:00.000Z'),
    ownerId: transaction.ownerId,
    resourceId: transaction.id,
    resourceType: 'transaction',
  });
}

function accountAuditEvent(accountValue: Account): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action: 'created',
    actorId: accountValue.ownerId,
    id: crypto.randomUUID(),
    occurredAt: new Date('2026-09-21T12:00:00.000Z'),
    ownerId: accountValue.ownerId,
    resourceId: accountValue.id,
    resourceType: 'account',
  });
}

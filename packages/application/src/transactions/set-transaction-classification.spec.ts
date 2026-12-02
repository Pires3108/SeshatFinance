import {
  Category,
  CostCenter,
  Currency,
  Money,
  Transaction,
  type FinancialAuditEvent,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import type { CategoryRepository } from '../classifications/manage-category.js';
import type { CostCenterRepository } from '../classifications/manage-cost-center.js';
import {
  OwnedTransactionNotFoundError,
  TransactionRequiresTransferMutationError,
  type TransactionFinancialLinkRepository,
  type TransactionRepository,
} from './create-transaction.js';
import {
  GetOwnedTransactionClassificationUseCase,
  InvalidOwnedTransactionClassificationError,
  InvalidSubcategorySelectionError,
  SetOwnedTransactionClassificationUseCase,
  type TransactionClassificationRepository,
  type TransactionClassificationSelection,
} from './set-transaction-classification.js';

const now = new Date('2026-09-21T12:00:00.000Z');
const ownerId = 'owner-id';

function transaction(): Transaction {
  return Transaction.create({
    accountId: 'account-id',
    amount: Money.fromDecimal('10.00', Currency.create('BRL', 2)),
    createdAt: now,
    description: null,
    id: 'transaction-id',
    kind: 'expense',
    occurredAt: now,
    ownerId,
  });
}

function category(id: string, parentCategoryId: string | null): Category {
  return Category.create({
    createdAt: now,
    id,
    name: id,
    ownerId,
    parentCategoryId,
  });
}

function createUseCase(values: {
  categories: readonly Category[];
  costCenters?: readonly CostCenter[];
  currentSelection?: TransactionClassificationSelection | null;
  onReplace?: (selection: TransactionClassificationSelection) => void;
  onAudit?: (event: FinancialAuditEvent) => void;
  transferId?: string | null;
}): SetOwnedTransactionClassificationUseCase {
  const transactions: TransactionRepository = {
    findByIdForOwner: (id, actorId) =>
      Promise.resolve(
        id === 'transaction-id' && actorId === ownerId ? transaction() : null,
      ),
    insert: () => Promise.resolve(),
    listForAccountOwner: () => Promise.resolve([]),
    save: () => Promise.resolve(true),
  };
  const categories: CategoryRepository = {
    findByIdForOwner: (id, actorId) =>
      Promise.resolve(
        values.categories.find(
          (value) => value.id === id && value.ownerId === actorId,
        ) ?? null,
      ),
    insert: () => Promise.resolve(),
    listForOwner: () => Promise.resolve(values.categories),
    save: () => Promise.resolve(true),
  };
  const links: TransactionFinancialLinkRepository = {
    findForecastResolutionByEntryForOwner: () => Promise.resolve(null),
    findTransferIdByEntryForOwner: () =>
      Promise.resolve(values.transferId ?? null),
  };
  const costCenters: CostCenterRepository = {
    findByIdForOwner: (id, actorId) =>
      Promise.resolve(
        values.costCenters?.find(
          (value) => value.id === id && value.ownerId === actorId,
        ) ?? null,
      ),
    insert: () => Promise.resolve(),
    listForOwner: () => Promise.resolve(values.costCenters ?? []),
    save: () => Promise.resolve(true),
  };
  const classifications: TransactionClassificationRepository = {
    getForOwner: () =>
      Promise.resolve(
        values.currentSelection === undefined
          ? {
              categoryId: null,
              costCenterId: null,
              subcategoryId: null,
            }
          : values.currentSelection,
      ),
    replaceForOwner: (_transactionId, _actorId, selection, auditEvent) => {
      values.onReplace?.(selection);
      values.onAudit?.(auditEvent);
      return Promise.resolve('updated');
    },
  };
  return new SetOwnedTransactionClassificationUseCase(
    transactions,
    links,
    categories,
    costCenters,
    classifications,
    { now: () => now },
    { generate: () => 'audit-event-id' },
  );
}

describe('SetOwnedTransactionClassificationUseCase', () => {
  it('atomically selects an owned root, child, and cost center', async () => {
    const root = category('root-id', null);
    const child = category('child-id', root.id);
    const center = CostCenter.create({
      createdAt: now,
      id: 'cost-center-id',
      name: 'Casa',
      ownerId,
    });
    let replaced: TransactionClassificationSelection | undefined;
    let auditEvent: FinancialAuditEvent | undefined;
    const useCase = createUseCase({
      categories: [root, child],
      costCenters: [center],
      onReplace: (selection) => {
        replaced = selection;
      },
      onAudit: (event) => {
        auditEvent = event;
      },
    });

    const result = await useCase.execute({
      actorId: ownerId,
      categoryId: root.id,
      costCenterId: center.id,
      subcategoryId: child.id,
      transactionId: 'transaction-id',
    });

    expect(result).toEqual(replaced);
    expect(auditEvent?.toSnapshot()).toEqual({
      action: 'updated',
      actorId: ownerId,
      id: 'audit-event-id',
      occurredAt: now,
      ownerId,
      resourceId: 'transaction-id',
      resourceType: 'transaction',
    });
  });

  it('rejects a new link to an archived cost center', async () => {
    const center = CostCenter.create({
      createdAt: now,
      id: 'center-id',
      name: 'Casa',
      ownerId,
    });
    center.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
    let replaced = false;
    const useCase = createUseCase({
      categories: [],
      costCenters: [center],
      onReplace: () => {
        replaced = true;
      },
    });

    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: null,
        costCenterId: center.id,
        subcategoryId: null,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(InvalidOwnedTransactionClassificationError);
    expect(replaced).toBe(false);
  });

  it('retains an archived cost center already linked to the transaction', async () => {
    const center = CostCenter.create({
      createdAt: now,
      id: 'center-id',
      name: 'Casa',
      ownerId,
    });
    center.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
    const selection = {
      categoryId: null,
      costCenterId: center.id,
      subcategoryId: null,
    };
    const useCase = createUseCase({
      categories: [],
      costCenters: [center],
      currentSelection: selection,
    });

    await expect(
      useCase.execute({
        actorId: ownerId,
        ...selection,
        transactionId: 'transaction-id',
      }),
    ).resolves.toEqual(selection);
  });

  it('rejects a child from another root', async () => {
    const root = category('root-id', null);
    const child = category('child-id', 'other-root-id');
    const useCase = createUseCase({ categories: [root, child] });

    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: root.id,
        costCenterId: null,
        subcategoryId: child.id,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(InvalidSubcategorySelectionError);
  });

  it('rejects a new link to an archived root, including its active child', async () => {
    const root = category('root-id', null);
    const child = category('child-id', root.id);
    root.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
    const useCase = createUseCase({ categories: [root, child] });

    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: root.id,
        costCenterId: null,
        subcategoryId: child.id,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(InvalidOwnedTransactionClassificationError);
  });

  it('rejects a new link to an archived child of an active root', async () => {
    const root = category('root-id', null);
    const child = category('child-id', root.id);
    child.setArchived(true, new Date('2026-09-21T13:00:00.000Z'));
    const useCase = createUseCase({ categories: [root, child] });

    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: root.id,
        costCenterId: null,
        subcategoryId: child.id,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(InvalidSubcategorySelectionError);
  });

  it('rejects a foreign or missing cost center', async () => {
    const useCase = createUseCase({ categories: [] });

    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: null,
        costCenterId: 'missing-id',
        subcategoryId: null,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(InvalidOwnedTransactionClassificationError);
  });

  it('rejects isolated classification changes for a transfer entry', async () => {
    const useCase = createUseCase({
      categories: [],
      transferId: 'transfer-id',
    });

    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: null,
        costCenterId: null,
        subcategoryId: null,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(TransactionRequiresTransferMutationError);
  });

  it('reports a transaction deleted after the initial ownership check on write', async () => {
    let replaced = false;
    const useCase = createUseCase({
      categories: [],
      currentSelection: null,
      onReplace: () => {
        replaced = true;
      },
    });
    await expect(
      useCase.execute({
        actorId: ownerId,
        categoryId: null,
        costCenterId: null,
        subcategoryId: null,
        transactionId: 'transaction-id',
      }),
    ).rejects.toBeInstanceOf(OwnedTransactionNotFoundError);
    expect(replaced).toBe(false);
  });
});

describe('GetOwnedTransactionClassificationUseCase', () => {
  it('reports a transaction deleted after the initial ownership check on read', async () => {
    const transactions: TransactionRepository = {
      findByIdForOwner: (): Promise<Transaction> =>
        Promise.resolve(transaction()),
      insert: (): Promise<void> => Promise.resolve(),
      listForAccountOwner: (): Promise<readonly Transaction[]> =>
        Promise.resolve([]),
      save: (): Promise<boolean> => Promise.resolve(true),
    };
    const selections: TransactionClassificationRepository = {
      getForOwner: (): Promise<null> => Promise.resolve(null),
      replaceForOwner: (): Promise<'unchanged'> => Promise.resolve('unchanged'),
    };
    const useCase = new GetOwnedTransactionClassificationUseCase(
      transactions,
      selections,
    );
    await expect(
      useCase.execute('transaction-id', ownerId),
    ).rejects.toBeInstanceOf(OwnedTransactionNotFoundError);
  });
});

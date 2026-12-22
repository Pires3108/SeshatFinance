import {
  compositeKey,
  compositeWindow,
  idsIn,
  idWindow,
  instant,
  money,
  optionalCivilDate,
  statesIn,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  linkedTransactionWhere,
  matchesLinkedTransaction,
  transactionExportSelect,
} from '../transactions/transaction-export-readers.js';

const goals: ExportSetReader = async (client, query) => {
  const rows = await client.goal.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      lifecycle: statesIn(query.states, {
        active: ['active', 'paused'],
        archived: ['archived'],
      }),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      deadline: optionalCivilDate(row.deadline),
      id: row.id,
      initial: money(row.initialMinorUnits, row),
      lifecycle: row.lifecycle,
      mode: row.mode,
      name: row.name,
      target: money(row.targetMinorUnits, row),
      updated_at: instant(row.updatedAt),
    },
  }));
};

const goalAccountLinks: ExportSetReader = async (client, query) => {
  const accounts = idsIn(query.criteria?.accountIds);
  const rows = await client.goalAccountLink.findMany({
    orderBy: [{ goalId: 'asc' }, { accountId: 'asc' }],
    take: query.limit,
    where: {
      AND: [accounts === null ? {} : { accountId: accounts }],
      ownerId: query.ownerId,
      ...compositeWindow<Prisma.GoalAccountLinkWhereInput>(
        query,
        (goalId, accountId) => ({ accountId, goalId }),
        (goalId, accountId) => [
          { goalId: { gt: goalId } },
          { accountId: { gt: accountId }, goalId },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.goalId, row.accountId),
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      goal_id: row.goalId,
      position: row.position,
      share:
        row.shareMinorUnits === null ||
        row.shareCurrencyCode === null ||
        row.shareCurrencyMinorUnitScale === null
          ? null
          : money(row.shareMinorUnits, {
              currencyCode: row.shareCurrencyCode,
              currencyMinorUnitScale: row.shareCurrencyMinorUnitScale,
            }),
      share_kind: row.shareKind,
    },
  }));
};

/** Selected by the entry that is split between the goals. */
const goalContributions: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const linked = linkedTransactionWhere(criteria);
  const rows = await client.goalContribution.findMany({
    include: {
      source: {
        select: {
          createdAt: true,
          transaction: { select: transactionExportSelect },
          updatedAt: true,
        },
      },
    },
    orderBy: [{ sourceTransactionId: 'asc' }, { goalId: 'asc' }],
    take: query.limit,
    where: {
      ownerId: query.ownerId,
      ...(linked === null ? {} : { source: { transaction: linked } }),
      ...compositeWindow<Prisma.GoalContributionWhereInput>(
        query,
        (sourceTransactionId, goalId) => ({ goalId, sourceTransactionId }),
        (sourceTransactionId, goalId) => [
          { sourceTransactionId: { gt: sourceTransactionId } },
          { goalId: { gt: goalId }, sourceTransactionId },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.sourceTransactionId, row.goalId),
    matches:
      criteria === null ||
      matchesLinkedTransaction(row.source.transaction, criteria),
    ownerId: row.ownerId,
    values: {
      amount: money(row.amountMinorUnits, row),
      created_at: instant(row.source.createdAt),
      goal_id: row.goalId,
      position: row.position,
      source_transaction_id: row.sourceTransactionId,
      updated_at: instant(row.source.updatedAt),
    },
  }));
};

export const goalExportReaders = {
  goal_account_links: goalAccountLinks,
  goal_contributions: goalContributions,
  goals,
};

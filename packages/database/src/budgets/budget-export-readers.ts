import {
  compositeKey,
  compositeWindow,
  idWindow,
  instant,
  money,
  statesIn,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';

/** The dimension is one typed relation, so the file has no loose id. */
const budgets: ExportSetReader = async (client, query) => {
  const rows = await client.budget.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      lifecycle: statesIn(query.states, {
        active: ['active'],
        archived: ['archived'],
      }),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => {
    const dimension = (kind: string): string | null =>
      row.dimensionKind === kind ? row.dimensionId : null;
    return {
      key: row.id,
      ownerId: row.ownerId,
      values: {
        account_id: dimension('account'),
        category_id: dimension('category'),
        cost_center_id: dimension('cost-center'),
        created_at: instant(row.createdAt),
        currency: row.currencyCode,
        dimension_kind: row.dimensionKind,
        id: row.id,
        lifecycle: row.lifecycle,
        name: row.name,
        updated_at: instant(row.updatedAt),
      },
    };
  });
};

const budgetLimits: ExportSetReader = async (client, query) => {
  const rows = await client.budgetLimitVersion.findMany({
    include: {
      budget: { select: { currencyCode: true, currencyMinorUnitScale: true } },
    },
    orderBy: [{ budgetId: 'asc' }, { effectiveFrom: 'asc' }],
    take: query.limit,
    where: {
      ownerId: query.ownerId,
      ...compositeWindow<Prisma.BudgetLimitVersionWhereInput>(
        query,
        (budgetId, effectiveFrom) => ({ budgetId, effectiveFrom }),
        (budgetId, effectiveFrom) => [
          { budgetId: { gt: budgetId } },
          { budgetId, effectiveFrom: { gt: effectiveFrom } },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.budgetId, row.effectiveFrom),
    ownerId: row.ownerId,
    values: {
      budget_id: row.budgetId,
      effective_from: row.effectiveFrom,
      limit: money(row.limitMinorUnits, row.budget),
    },
  }));
};

export const budgetExportReaders = { budget_limits: budgetLimits, budgets };

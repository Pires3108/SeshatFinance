import type { ExportCriteria } from '@seshat/application';

import {
  civilDate,
  civilPeriod,
  idsIn,
  idWindow,
  inPeriod,
  instant,
  instantWindow,
  money,
  optionalCivilDate,
  optionalInstant,
  optionalMoney,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  matchesTransaction,
  transactionExportSelect,
  transactionExportWhere,
} from '../transactions/transaction-export-readers.js';

/** A card belongs to the account that pays its invoices. */
function cardWhere(
  criteria: ExportCriteria | null,
): Prisma.CreditCardWhereInput {
  const accounts = idsIn(criteria?.accountIds);
  return accounts === null ? {} : { paymentAccountId: accounts };
}

/**
 * Selection of a purchase, shared by its plans, installments and changes. A
 * purchase has no zone of its own; its civil date uses the export zone.
 */
function purchaseWhere(
  criteria: ExportCriteria | null,
): Prisma.CardPurchaseWhereInput {
  const categories = idsIn(criteria?.categoryIds);
  const occurredAt = instantWindow(criteria);
  return {
    card: cardWhere(criteria),
    ...(categories === null
      ? {}
      : {
          OR: [
            { categoryId: categories },
            { category: { parentCategoryId: categories } },
          ],
        }),
    ...(occurredAt === null ? {} : { occurredAt }),
  };
}

function purchaseMatches(
  purchase: Readonly<{ occurredAt: Date }>,
  criteria: ExportCriteria | null,
): boolean {
  return (
    criteria === null ||
    inPeriod(criteria, purchase.occurredAt, criteria.timeZone)
  );
}

const creditCards: ExportSetReader = async (client, query) => {
  const rows = await client.creditCard.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      ...cardWhere(query.criteria),
      id: idWindow(query),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      attention_days: row.attentionDays,
      brand: row.brand,
      closing_boundary: row.closingBoundary,
      closing_day: row.closingDay,
      created_at: instant(row.createdAt),
      due_day: row.dueDay,
      id: row.id,
      limit: money(row.limitMinorUnits, row),
      name: row.name,
      payment_account_id: row.paymentAccountId,
    },
  }));
};

const cardPurchases: ExportSetReader = async (client, query) => {
  const rows = await client.cardPurchase.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      ...purchaseWhere(query.criteria),
      id: idWindow(query),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches: purchaseMatches(row, query.criteria),
    ownerId: row.ownerId,
    values: {
      amount: money(row.amountMinorUnits, row),
      card_id: row.cardId,
      category_id: row.categoryId,
      created_at: instant(row.createdAt),
      cycle_closes_on: civilDate(row.cycleClosesOn),
      description: row.description,
      external_id: row.externalId,
      id: row.id,
      occurred_at: instant(row.occurredAt),
      posted_after_close: row.postedAfterClose,
    },
  }));
};

const cardInstallmentPlans: ExportSetReader = async (client, query) => {
  const rows = await client.cardInstallmentPlan.findMany({
    include: { purchase: { select: { occurredAt: true } } },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      purchase: purchaseWhere(query.criteria),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches: purchaseMatches(row.purchase, query.criteria),
    ownerId: row.ownerId,
    values: {
      calculation_version: row.calculationVersion,
      card_id: row.cardId,
      created_at: instant(row.createdAt),
      id: row.id,
      installment_count: row.installmentCount,
      interest: money(row.interestMinorUnits, row),
      principal: money(row.principalMinorUnits, row),
      purchase_id: row.purchaseId,
      rate_method: row.rateMethod,
      rate_percent_per_period: row.ratePercentPerPeriod,
      rate_periodicity: row.ratePeriodicity,
      renegotiated_from_id: row.renegotiatedFromId,
      status: row.status,
      total: money(row.totalMinorUnits, row),
    },
  }));
};

const cardInstallments: ExportSetReader = async (client, query) => {
  const rows = await client.cardInstallment.findMany({
    include: {
      plan: { select: { purchase: { select: { occurredAt: true } } } },
    },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      plan: { purchase: purchaseWhere(query.criteria) },
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches: purchaseMatches(row.plan.purchase, query.criteria),
    ownerId: row.ownerId,
    values: {
      amount: money(row.amountMinorUnits, row),
      card_id: row.cardId,
      cycle_closes_on: civilDate(row.cycleClosesOn),
      id: row.id,
      interest: money(row.interestMinorUnits, row),
      number: row.number,
      plan_id: row.planId,
      principal: money(row.principalMinorUnits, row),
    },
  }));
};

const cardInstallmentPlanChanges: ExportSetReader = async (client, query) => {
  const rows = await client.cardInstallmentPlanChange.findMany({
    include: {
      plan: {
        select: {
          currencyCode: true,
          currencyMinorUnitScale: true,
          purchase: { select: { occurredAt: true } },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      plan: { purchase: purchaseWhere(query.criteria) },
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches: purchaseMatches(row.plan.purchase, query.criteria),
    ownerId: row.ownerId,
    values: {
      amount: optionalMoney(row.amountMinorUnits, row.plan),
      discount: optionalMoney(row.discountMinorUnits, row.plan),
      effective_cycle_closes_on: optionalCivilDate(row.effectiveCycleClosesOn),
      id: row.id,
      kind: row.kind,
      new_plan_id: row.newPlanId,
      plan_id: row.planId,
      reason: row.reason,
      recorded_at: instant(row.recordedAt),
      reversed_change_id: row.reversedChangeId,
      sequence: row.sequence,
    },
  }));
};

/** The period of an invoice is its closing date. */
const cardInvoices: ExportSetReader = async (client, query) => {
  const closesOn = civilPeriod(query.criteria);
  const rows = await client.cardInvoice.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      card: cardWhere(query.criteria),
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(closesOn === null ? {} : { closesOn }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      card_id: row.cardId,
      closed_at: optionalInstant(row.closedAt),
      closed_total: optionalMoney(row.closedTotalMinorUnits, row),
      closes_on: civilDate(row.closesOn),
      closing_boundary: row.closingBoundary,
      configuration_pending: row.configurationPending,
      created_at: instant(row.createdAt),
      currency: row.currencyCode,
      due_on: civilDate(row.dueOn),
      first_purchase_date: civilDate(row.firstPurchaseDate),
      holiday_dataset_version: row.holidayDatasetVersion,
      id: row.id,
      last_purchase_date: civilDate(row.lastPurchaseDate),
      scheduled_due_on: civilDate(row.scheduledDueOn),
      status: row.status,
      time_zone: row.timeZone,
    },
  }));
};

/** Selected by the entry that paid the invoice. */
const invoiceSettlements: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const rows = await client.invoiceSettlement.findMany({
    include: { transaction: { select: transactionExportSelect } },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(criteria === null
        ? {}
        : { transaction: transactionExportWhere(query) }),
    },
  });
  // The settlement stores the natural key of the invoice (card and cycle).
  const cycle = (cardId: string, closesOn: Date): string =>
    `${cardId}:${civilDate(closesOn)}`;
  const invoices = new Map(
    (rows.length === 0
      ? []
      : await client.cardInvoice.findMany({
          select: { cardId: true, closesOn: true, id: true },
          where: {
            cardId: { in: [...new Set(rows.map((row) => row.cardId))] },
            closesOn: { in: rows.map((row) => row.invoiceClosesOn) },
            ownerId: query.ownerId,
          },
        })
    ).map((invoice) => [cycle(invoice.cardId, invoice.closesOn), invoice.id]),
  );
  return rows.map((row) => ({
    key: row.id,
    matches: criteria === null || matchesTransaction(row.transaction, criteria),
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      amount: money(row.amountMinorUnits, row),
      card_id: row.cardId,
      created_at: instant(row.createdAt),
      id: row.id,
      invoice_closes_on: civilDate(row.invoiceClosesOn),
      invoice_id: invoices.get(cycle(row.cardId, row.invoiceClosesOn)) ?? null,
      paid_at: instant(row.paidAt),
      transaction_id: row.transactionId,
    },
  }));
};

export const cardExportReaders = {
  card_installment_plan_changes: cardInstallmentPlanChanges,
  card_installment_plans: cardInstallmentPlans,
  card_installments: cardInstallments,
  card_invoices: cardInvoices,
  card_purchases: cardPurchases,
  credit_cards: creditCards,
  invoice_settlements: invoiceSettlements,
};

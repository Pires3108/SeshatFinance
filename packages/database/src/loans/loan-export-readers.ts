import type { ExportCriteria } from '@seshat/application';

import {
  civilDate,
  civilPeriod,
  compositeKey,
  compositeWindow,
  idsIn,
  idWindow,
  inPeriod,
  instant,
  instantWindow,
  money,
  optionalCivilDate,
  optionalMoney,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';

const currency = {
  currencyCode: true,
  currencyMinorUnitScale: true,
} as const;

/** Counterparty of a loan, also of its parts; the period is not shared. */
function loanWhere(criteria: ExportCriteria | null): Prisma.LoanWhereInput {
  const counterparties = idsIn(criteria?.counterpartyIds);
  return counterparties === null ? {} : { counterpartyId: counterparties };
}

const loans: ExportSetReader = async (client, query) => {
  const contractedOn = civilPeriod(query.criteria);
  const rows = await client.loan.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      ...loanWhere(query.criteria),
      id: idWindow(query),
      ownerId: query.ownerId,
      ...(contractedOn === null ? {} : { contractedOn }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      allocation_order: row.allocationOrder,
      business_day_rule: row.businessDayRule,
      calculation_version: row.calculationVersion,
      contracted_on: civilDate(row.contractedOn),
      counterparty_id: row.counterpartyId,
      created_at: instant(row.createdAt),
      declared_amounts:
        row.profile === 'declared'
          ? row.declaredAmounts.map((amount) => ({
              amount,
              currency: row.currencyCode,
            }))
          : null,
      description: row.description,
      direction: row.direction,
      first_due_on: civilDate(row.firstDueOn),
      id: row.id,
      installment_count: row.installmentCount,
      late_fee_percent: row.lateFeePercent,
      principal: money(row.principalMinorUnits, row),
      profile: row.profile,
      rate_method: row.rateMethod,
      rate_percent_per_period: row.ratePercentPerPeriod,
      rate_periodicity: row.ratePeriodicity,
      renegotiated_from_id: row.renegotiatedFromId,
    },
  }));
};

/** The period of an installment is the date it is due. */
const loanInstallments: ExportSetReader = async (client, query) => {
  const dueOn = civilPeriod(query.criteria);
  const rows = await client.loanInstallment.findMany({
    include: { loan: { select: currency } },
    orderBy: [{ loanId: 'asc' }, { number: 'asc' }],
    take: query.limit,
    where: {
      loan: loanWhere(query.criteria),
      ownerId: query.ownerId,
      ...(dueOn === null ? {} : { dueOn }),
      ...compositeWindow<Prisma.LoanInstallmentWhereInput>(
        query,
        (loanId, number) => ({ loanId, number: Number(number) }),
        (loanId, number) => [
          { loanId: { gt: loanId } },
          { loanId, number: { gt: Number(number) } },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.loanId, row.number),
    ownerId: row.ownerId,
    values: {
      amount: money(row.amountMinorUnits, row.loan),
      due_on: civilDate(row.dueOn),
      interest: money(row.interestMinorUnits, row.loan),
      loan_id: row.loanId,
      number: row.number,
      principal: money(row.principalMinorUnits, row.loan),
      scheduled_due_on: civilDate(row.scheduledDueOn),
    },
  }));
};

/**
 * The period of an event is its declared date. A reversal has none and uses
 * the instant it was recorded, in the export zone.
 */
const loanEvents: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const occurredOn = civilPeriod(criteria);
  const recordedAt = instantWindow(criteria);
  const rows = await client.loanEvent.findMany({
    include: { loan: { select: currency } },
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      loan: loanWhere(criteria),
      ownerId: query.ownerId,
      ...(occurredOn === null || recordedAt === null
        ? {}
        : { OR: [{ occurredOn }, { occurredOn: null, recordedAt }] }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    matches:
      criteria === null ||
      row.occurredOn !== null ||
      inPeriod(criteria, row.recordedAt, criteria.timeZone),
    ownerId: row.ownerId,
    values: {
      // An empty list means the payment kept the order of the loan.
      allocation_order:
        row.allocationOrder.length === 0 ? null : row.allocationOrder,
      amount: optionalMoney(row.amountMinorUnits, row.loan),
      declared_fee: optionalMoney(row.declaredFeeMinorUnits, row.loan),
      discount: optionalMoney(row.discountMinorUnits, row.loan),
      excess: row.excess,
      id: row.id,
      kind: row.kind,
      loan_id: row.loanId,
      new_loan_id: row.newLoanId,
      occurred_on: optionalCivilDate(row.occurredOn),
      reason: row.reason,
      recorded_at: instant(row.recordedAt),
      reversed_event_id: row.reversedEventId,
      sequence: row.sequence,
    },
  }));
};

export const loanExportReaders = {
  loan_events: loanEvents,
  loan_installments: loanInstallments,
  loans,
};

import {
  civilDate,
  civilPeriod,
  idsIn,
  idWindow,
  instant,
  money,
  optionalCivilDate,
  statesIn,
  type ExportSetReader,
} from '../exports/export-query.js';

const investments: ExportSetReader = async (client, query) => {
  const rows = await client.investment.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      lifecycle: statesIn(query.states, {
        active: ['active'],
        archived: ['archived'],
        trashed: ['trashed'],
      }),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      code: row.code,
      created_at: instant(row.createdAt),
      currency: row.currencyCode,
      id: row.id,
      institution: row.institution,
      lifecycle: row.lifecycle,
      liquidity_days: row.liquidityDays,
      liquidity_kind: row.liquidityKind,
      maturity_date: optionalCivilDate(row.maturityDate),
      name: row.name,
      rate_indexer: row.rateIndexer,
      rate_percent: row.ratePercent,
      start_date: civilDate(row.startDate),
      type: row.type,
      updated_at: instant(row.updatedAt),
    },
  }));
};

/** The period uses the civil date recorded with the event. */
const investmentEvents: ExportSetReader = async (client, query) => {
  const accounts = idsIn(query.criteria?.accountIds);
  const occurredOn = civilPeriod(query.criteria);
  const rows = await client.investmentEvent.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      lifecycle: statesIn(query.states, {
        active: ['active'],
        trashed: ['trashed'],
      }),
      ownerId: query.ownerId,
      ...(accounts === null ? {} : { accountId: accounts }),
      ...(occurredOn === null ? {} : { occurredOn }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      account_id: row.accountId,
      amount: money(row.amountMinorUnits, row),
      created_at: instant(row.createdAt),
      id: row.id,
      investment_id: row.investmentId,
      kind: row.kind,
      lifecycle: row.lifecycle,
      note: row.note,
      occurred_at: instant(row.occurredAt),
      occurred_on: civilDate(row.occurredOn),
      quantity: row.quantity?.toFixed() ?? null,
      time_zone: row.timeZone,
      transaction_id: row.transactionId,
      // Up to 8 decimal places, more than the currency scale (RN-072).
      unit_price:
        row.unitPrice === null
          ? null
          : { amount: row.unitPrice.toFixed(), currency: row.currencyCode },
      updated_at: instant(row.updatedAt),
    },
  }));
};

const investmentCurrentValues: ExportSetReader = async (client, query) => {
  const rows = await client.investmentCurrentValue.findMany({
    orderBy: { investmentId: 'asc' },
    take: query.limit,
    where: { investmentId: idWindow(query), ownerId: query.ownerId },
  });
  return rows.map((row) => ({
    key: row.investmentId,
    ownerId: row.ownerId,
    values: {
      amount: money(row.amountMinorUnits, row),
      created_at: instant(row.createdAt),
      investment_id: row.investmentId,
      reference_date: civilDate(row.referenceDate),
      updated_at: instant(row.updatedAt),
    },
  }));
};

export const investmentExportReaders = {
  investment_current_values: investmentCurrentValues,
  investment_events: investmentEvents,
  investments,
};

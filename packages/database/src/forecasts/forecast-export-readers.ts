import type {
  ExportCriteria,
  ExportJson,
  ExportMoney,
  ForecastScenario,
} from '@seshat/application';
import {
  CivilDate,
  Money,
  type ForecastOccurrenceResolutionSnapshot,
  type MoneySnapshot,
} from '@seshat/domain';

import {
  civilDate,
  civilPeriod,
  compositeKey,
  compositeWindow,
  idsIn,
  idWindow,
  instant,
  money,
  optionalCivilDate,
  optionalInstant,
  statesIn,
  type ExportSetReader,
} from '../exports/export-query.js';
import type { Prisma } from '../generated/prisma/client.js';

type ProjectedSnapshot = ForecastOccurrenceResolutionSnapshot['projected'];
type Hypothesis = ForecastScenario['hypotheses'][number];
type BaseTotal = ForecastScenario['baseTotals'][number];

const recurrenceRules: ExportSetReader = async (client, query) => {
  const rows = await client.recurrenceRule.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: {
      id: idWindow(query),
      lifecycle: statesIn(query.states, {
        active: ['active', 'ended'],
        trashed: ['trashed'],
      }),
      ownerId: query.ownerId,
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      ended_on: optionalCivilDate(row.endedOn),
      id: row.id,
      lifecycle: row.lifecycle,
      start_on: civilDate(row.startOn),
      time_zone: row.timeZone,
      updated_at: instant(row.updatedAt),
    },
  }));
};

const recurrenceRuleVersions: ExportSetReader = async (client, query) => {
  const rows = await client.recurrenceRuleVersion.findMany({
    orderBy: [{ ruleId: 'asc' }, { ruleVersion: 'asc' }],
    take: query.limit,
    where: {
      ownerId: query.ownerId,
      ...compositeWindow<Prisma.RecurrenceRuleVersionWhereInput>(
        query,
        (ruleId, version) => ({ ruleId, ruleVersion: Number(version) }),
        (ruleId, version) => [
          { ruleId: { gt: ruleId } },
          { ruleId, ruleVersion: { gt: Number(version) } },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.ruleId, row.ruleVersion),
    ownerId: row.ownerId,
    values: {
      ...plannedTerms(row),
      created_at: instant(row.createdAt),
      custom_unit: row.customUnit,
      effective_from: civilDate(row.effectiveFrom),
      end_on: optionalCivilDate(row.endOn),
      frequency: row.frequency,
      interval_count: row.intervalCount,
      missing_day_policy: row.missingDayPolicy,
      occurrence_count: row.occurrenceCount,
      rule_id: row.ruleId,
      rule_version: row.ruleVersion,
      status: row.status,
      subscription: row.isSubscription,
    },
  }));
};

/** The period is the due date; an event without one matches no period. */
const forecastEvents: ExportSetReader = async (client, query) => {
  const { criteria } = query;
  const accounts = idsIn(criteria?.accountIds);
  const categories = idsIn(criteria?.categoryIds);
  const counterparties = idsIn(criteria?.counterpartyIds);
  const dueOn = civilPeriod(criteria);
  const rows = await client.forecastEvent.findMany({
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
      ...(accounts === null ? {} : { accountId: accounts }),
      ...(categories === null
        ? {}
        : { OR: [{ categoryId: categories }, { subcategoryId: categories }] }),
      ...(counterparties === null ? {} : { counterpartyId: counterparties }),
      ...(dueOn === null ? {} : { dueOn }),
    },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      ...plannedTerms(row),
      archived_at: optionalInstant(row.archivedAt),
      created_at: instant(row.createdAt),
      due_at: optionalInstant(row.dueAt),
      due_on: optionalCivilDate(row.dueOn),
      id: row.id,
      lifecycle: row.lifecycle,
      time_zone: row.timeZone,
      trashed_at: optionalInstant(row.trashedAt),
      updated_at: instant(row.updatedAt),
    },
  }));
};

/** Filters use the terms copied when the occurrence was resolved. */
const forecastOccurrenceResolutions: ExportSetReader = async (
  client,
  query,
) => {
  const rows = await client.forecastOccurrenceResolution.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: { id: idWindow(query), ownerId: query.ownerId },
  });
  return rows.map((row) => {
    // Written only by this module from the domain snapshot type.
    const projected = row.projectedSnapshot as unknown as ProjectedSnapshot;
    return {
      key: row.id,
      matches: matchesProjected(
        projected,
        optionalCivilDate(row.scheduledOn) ?? projected.scheduledOn,
        query.criteria,
      ),
      ownerId: row.ownerId,
      values: {
        created_at: instant(row.createdAt),
        forecast_event_id: row.forecastEventId,
        id: row.id,
        projected: projectedDocument(projected),
        replaced_by_id: row.replacedById,
        rescheduled_on: optionalCivilDate(row.rescheduledOn),
        rule_id: row.ruleId,
        rule_version: row.ruleVersion,
        scheduled_on: optionalCivilDate(row.scheduledOn),
        source: row.source,
        state: row.state,
        transaction_id: row.transactionId,
        undone_at: optionalInstant(row.undoneAt),
      },
    };
  });
};

const forecastScenarios: ExportSetReader = async (client, query) => {
  const rows = await client.forecastScenario.findMany({
    orderBy: { id: 'asc' },
    take: query.limit,
    where: { id: idWindow(query), ownerId: query.ownerId },
  });
  return rows.map((row) => ({
    key: row.id,
    ownerId: row.ownerId,
    values: {
      base_totals: (row.baseTotals as unknown as readonly BaseTotal[]).map(
        ({ expense, income }) => ({
          expense: moneyOf(expense),
          income: moneyOf(income),
        }),
      ),
      created_at: instant(row.createdAt),
      from: row.from,
      hypotheses: hypothesesDocument(row.hypotheses),
      id: row.id,
      name: row.name,
      scenario_version: row.version,
      to: row.to,
    },
  }));
};

const forecastScenarioRevisions: ExportSetReader = async (client, query) => {
  const rows = await client.forecastScenarioRevision.findMany({
    orderBy: [{ scenarioId: 'asc' }, { version: 'asc' }],
    take: query.limit,
    where: {
      ownerId: query.ownerId,
      ...compositeWindow<Prisma.ForecastScenarioRevisionWhereInput>(
        query,
        (scenarioId, version) => ({ scenarioId, version: Number(version) }),
        (scenarioId, version) => [
          { scenarioId: { gt: scenarioId } },
          { scenarioId, version: { gt: Number(version) } },
        ],
      ),
    },
  });
  return rows.map((row) => ({
    key: compositeKey(row.scenarioId, row.version),
    ownerId: row.ownerId,
    values: {
      created_at: instant(row.createdAt),
      hypotheses: hypothesesDocument(row.hypotheses),
      scenario_id: row.scenarioId,
      scenario_version: row.version,
    },
  }));
};

type PlannedRow = Readonly<{
  kind: string;
  amountMinorUnits: Prisma.Decimal;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  mandatory: boolean;
}>;

function plannedTerms(row: PlannedRow): Readonly<Record<string, ExportJson>> {
  return {
    account_id: row.accountId,
    amount: money(row.amountMinorUnits, row),
    category_id: row.categoryId,
    cost_center_id: row.costCenterId,
    counterparty_id: row.counterpartyId,
    counterparty_name: row.counterpartyName,
    description: row.description,
    kind: row.kind,
    mandatory: row.mandatory,
    subcategory_id: row.subcategoryId,
  };
}

function matchesProjected(
  projected: ProjectedSnapshot,
  scheduledOn: string,
  criteria: ExportCriteria | null,
): boolean {
  if (criteria === null) return true;
  const oneOf = (ids: readonly string[], values: (string | null)[]): boolean =>
    ids.length === 0 ||
    values.some((value) => value !== null && ids.includes(value));
  const date = CivilDate.parse(scheduledOn);
  return (
    oneOf(criteria.accountIds, [projected.accountId]) &&
    oneOf(criteria.categoryIds, [
      projected.categoryId,
      projected.subcategoryId,
    ]) &&
    oneOf(criteria.counterpartyIds, [projected.counterpartyId]) &&
    (criteria.from === null || date.compare(criteria.from) >= 0) &&
    (criteria.toExclusive === null || date.compare(criteria.toExclusive) < 0)
  );
}

/**
 * Terms copied at the time of the decision. Their ids are part of that copy
 * and not relations: the record they name may be outside the export.
 */
function projectedDocument(
  value: ProjectedSnapshot,
): Readonly<Record<string, ExportJson>> {
  return {
    account_id: value.accountId,
    amount: moneyOf(value.amount),
    category_id: value.categoryId,
    cost_center_id: value.costCenterId,
    counterparty_id: value.counterpartyId,
    counterparty_name: value.counterpartyName,
    description: value.description,
    due_at: value.dueAt,
    kind: value.kind,
    mandatory: value.mandatory,
    scheduled_on: value.scheduledOn,
    subcategory_id: value.subcategoryId,
    time_zone: value.timeZone,
  };
}

/** The independent copy a scenario keeps of the projection (ADR-046). */
function hypothesesDocument(value: unknown): ExportJson {
  // Written only by this module from the domain hypothesis type.
  return (value as readonly Hypothesis[]).map((hypothesis) => ({
    ...projectedDocument(hypothesis),
    event_id: hypothesis.eventId,
    occurrence_id: hypothesis.id,
    present: hypothesis.present,
    recurrence: hypothesis.recurrence,
    rule_id: hypothesis.ruleId,
    rule_version: hypothesis.ruleVersion,
    source: hypothesis.source,
    subscription: hypothesis.subscription ?? false,
  }));
}

function moneyOf(value: MoneySnapshot): ExportMoney {
  return {
    amount: Money.restore(value).toDecimal(),
    currency: value.currency.code,
  };
}

export const forecastExportReaders = {
  forecast_events: forecastEvents,
  forecast_occurrence_resolutions: forecastOccurrenceResolutions,
  forecast_scenario_revisions: forecastScenarioRevisions,
  forecast_scenarios: forecastScenarios,
  recurrence_rule_versions: recurrenceRuleVersions,
  recurrence_rules: recurrenceRules,
};

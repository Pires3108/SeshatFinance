import type { paths } from '@seshat/contracts';

type ListResponse =
  paths['/api/v1/exports']['get']['responses'][200]['content']['application/json'];

export type ExportItem = ListResponse['items'][number];
export type ExportRequest =
  paths['/api/v1/exports']['post']['requestBody']['content']['application/json'];
export type ExportSelection = ExportItem['selection'];
export type ExportSet = ExportSelection['sets'][number];
export type ExportFormat = ExportItem['format'];
export type ExportStatus = ExportItem['status'];
export type ExportFailureCode = NonNullable<ExportItem['failureCode']>;

/** Groups of data sets the holder chooses from. */
export const exportGroups = [
  'accounts',
  'transactions',
  'registers',
  'cards',
  'loans',
  'budgets',
  'goals',
  'investments',
  'forecast',
  'imports',
  'profile',
] as const;
export type ExportGroup = (typeof exportGroups)[number];

/** Every set of the contract has one group: a new set fails the typecheck. */
export const groupOfSet: Readonly<Record<ExportSet, ExportGroup>> = {
  user_profile: 'profile',
  time_zone_changes: 'profile',
  holiday_settings: 'profile',
  declared_holidays: 'profile',
  notification_preferences: 'profile',
  manual_exchange_quotes: 'accounts',
  counterparties: 'registers',
  categories: 'registers',
  tags: 'registers',
  cost_centers: 'registers',
  accounts: 'accounts',
  account_reserves: 'accounts',
  credit_cards: 'cards',
  import_mapping_templates: 'imports',
  import_batches: 'imports',
  transactions: 'transactions',
  transfers: 'transactions',
  balance_adjustments: 'transactions',
  refund_links: 'transactions',
  card_purchases: 'cards',
  card_installment_plans: 'cards',
  card_installments: 'cards',
  card_installment_plan_changes: 'cards',
  card_invoices: 'cards',
  invoice_settlements: 'cards',
  loans: 'loans',
  loan_installments: 'loans',
  loan_events: 'loans',
  goals: 'goals',
  goal_account_links: 'goals',
  goal_contributions: 'goals',
  budgets: 'budgets',
  budget_limits: 'budgets',
  investments: 'investments',
  investment_events: 'investments',
  investment_current_values: 'investments',
  recurrence_rules: 'forecast',
  recurrence_rule_versions: 'forecast',
  forecast_events: 'forecast',
  forecast_occurrence_resolutions: 'forecast',
  forecast_scenarios: 'forecast',
  forecast_scenario_revisions: 'forecast',
};

/** Known values, typed so that a contract change fails the typecheck. */
const statuses: Readonly<Record<ExportStatus, true>> = {
  queued: true,
  running: true,
  done: true,
  failed: true,
  expired: true,
};
const formats: Readonly<Record<ExportFormat, true>> = { csv: true, json: true };
const failureCodes: Readonly<Record<ExportFailureCode, true>> = {
  access_revoked: true,
  file_too_large: true,
  file_unavailable: true,
  format_limit: true,
  generation_failed: true,
  timed_out: true,
  too_many_records: true,
};
const recordStates: Readonly<Record<ExportSelection['states'][number], true>> =
  { active: true, archived: true, trashed: true };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKeyOf(value: unknown, known: object): boolean {
  return typeof value === 'string' && Object.hasOwn(known, value);
}

function isInstant(value: unknown): boolean {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isIdList(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every((id) => typeof id === 'string' && UUID.test(id)))
  );
}

function isCivilDateOrNull(value: unknown): boolean {
  return (
    value === null || (typeof value === 'string' && CIVIL_DATE.test(value))
  );
}

function isSelection(value: unknown): value is ExportSelection {
  return (
    isRecord(value) &&
    Array.isArray(value.sets) &&
    value.sets.every((set) => isKeyOf(set, groupOfSet)) &&
    Array.isArray(value.states) &&
    value.states.every((state) => isKeyOf(state, recordStates)) &&
    typeof value.timeZone === 'string' &&
    isCivilDateOrNull(value.from) &&
    isCivilDateOrNull(value.toExclusive) &&
    isIdList(value.accountIds) &&
    isIdList(value.categoryIds) &&
    isIdList(value.counterpartyIds)
  );
}

export function isExportItem(value: unknown): value is ExportItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    UUID.test(value.id) &&
    isKeyOf(value.format, formats) &&
    isKeyOf(value.status, statuses) &&
    (value.failureCode === null || isKeyOf(value.failureCode, failureCodes)) &&
    (value.recordsTotal === null || isCount(value.recordsTotal)) &&
    isCount(value.recordsWritten) &&
    (value.sizeBytes === null || isCount(value.sizeBytes)) &&
    isInstant(value.requestedAt) &&
    (value.completedAt === null || isInstant(value.completedAt)) &&
    (value.expiresAt === null || isInstant(value.expiresAt)) &&
    isSelection(value.selection)
  );
}

/** The list, or null when the response is not the expected one. */
export function parseExportList(value: unknown): readonly ExportItem[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const items: readonly unknown[] = value.items;
  return items.every(isExportItem) ? items : null;
}

import type { ExportFieldKind } from './export-values.js';

/**
 * Portable export contract, version 1 (US-082, ADR-060, RII-021).
 *
 * This matrix is the single definition of what an export holds: the sets, the
 * fields of each set, their order and their relations. Changing a set, a
 * field, an order or a meaning needs a new EXPORT_SCHEMA_VERSION and the
 * matching line of ADR-060.
 */
export const EXPORT_SCHEMA = 'seshat-finance-export' as const;
export const EXPORT_SCHEMA_VERSION = '1' as const;

/** Every set, in the order they are written. */
export const EXPORT_SETS = [
  'user_profile',
  'time_zone_changes',
  'holiday_settings',
  'declared_holidays',
  'notification_preferences',
  'manual_exchange_quotes',
  'counterparties',
  'categories',
  'tags',
  'cost_centers',
  'accounts',
  'account_reserves',
  'credit_cards',
  'import_mapping_templates',
  'import_batches',
  'transactions',
  'transfers',
  'balance_adjustments',
  'refund_links',
  'card_purchases',
  'card_installment_plans',
  'card_installments',
  'card_installment_plan_changes',
  'card_invoices',
  'invoice_settlements',
  'loans',
  'loan_installments',
  'loan_events',
  'goals',
  'goal_account_links',
  'goal_contributions',
  'budgets',
  'budget_limits',
  'investments',
  'investment_events',
  'investment_current_values',
  'recurrence_rules',
  'recurrence_rule_versions',
  'forecast_events',
  'forecast_occurrence_resolutions',
  'forecast_scenarios',
  'forecast_scenario_revisions',
] as const;
export type ExportSetName = (typeof EXPORT_SETS)[number];

export const EXPORT_FILTERS = [
  'period',
  'accounts',
  'categories',
  'counterparties',
] as const;
export type ExportFilterName = (typeof EXPORT_FILTERS)[number];

export type ExportField = Readonly<{
  name: string;
  kind: ExportFieldKind;
  nullable: boolean;
  /** Set whose `id` this field holds; the relation is closed (ADR-060). */
  references: ExportSetName | null;
  /** Field with the IANA zone of an instant; the export zone when null. */
  zoneField: string | null;
}>;

export type ExportSetDefinition = Readonly<{
  /**
   * `movement` sets hold dated or classified facts: a record without the
   * attribute of an active filter does not match it. `register` sets are
   * configuration and history that ignore the filters they do not have.
   */
  nature: 'movement' | 'register';
  fields: readonly ExportField[];
  /** Fields of the stable order, ascending; the record key breaks ties. */
  order: readonly string[];
  /** Filters that select records of this set. */
  filters: readonly ExportFilterName[];
  /** Records read at a time; small for sets with large documents. */
  pageSize: number;
}>;

const DEFAULT_PAGE_SIZE = 1000;
/** One scenario may copy 5,000 projected occurrences (ADR-046). */
const DOCUMENT_PAGE_SIZE = 5;

type FieldOptions = Readonly<{
  references?: ExportSetName;
  zoneField?: string;
}>;

function required(
  name: string,
  kind: ExportFieldKind,
  options: FieldOptions = {},
): ExportField {
  return {
    kind,
    name,
    nullable: false,
    references: options.references ?? null,
    zoneField: options.zoneField ?? null,
  };
}

function optional(
  name: string,
  kind: ExportFieldKind,
  options: FieldOptions = {},
): ExportField {
  return { ...required(name, kind, options), nullable: true };
}

const reference = (name: string, references: ExportSetName): ExportField =>
  required(name, 'uuid', { references });
const optionalReference = (
  name: string,
  references: ExportSetName,
): ExportField => optional(name, 'uuid', { references });

const id = required('id', 'uuid');
const createdAt = required('created_at', 'instant');
const updatedAt = required('updated_at', 'instant');

/** Rate terms of a loan or installment plan; all null without interest. */
const interestTerms: readonly ExportField[] = [
  optional('rate_method', 'code'),
  optional('rate_percent_per_period', 'decimal'),
  optional('rate_periodicity', 'code'),
];

/** Classification shared by recurrence versions and forecast events. */
const plannedTerms: readonly ExportField[] = [
  required('kind', 'code'),
  required('amount', 'money'),
  required('description', 'text'),
  optionalReference('account_id', 'accounts'),
  optionalReference('category_id', 'categories'),
  optionalReference('subcategory_id', 'categories'),
  optionalReference('cost_center_id', 'cost_centers'),
  optionalReference('counterparty_id', 'counterparties'),
  optional('counterparty_name', 'text'),
  required('mandatory', 'boolean'),
];

function define(
  nature: ExportSetDefinition['nature'],
  fields: readonly ExportField[],
  order: readonly string[],
  filters: readonly ExportFilterName[] = [],
  pageSize: number = DEFAULT_PAGE_SIZE,
): ExportSetDefinition {
  return { fields, filters, nature, order, pageSize };
}

export const EXPORT_CONTRACT: Readonly<
  Record<ExportSetName, ExportSetDefinition>
> = {
  user_profile: define(
    'register',
    [
      optional('display_name', 'text'),
      required('locale', 'code'),
      required('time_zone', 'zone'),
      required('presentation_currency', 'code'),
      required('refund_presentation', 'code'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  time_zone_changes: define(
    'register',
    [
      id,
      required('previous_time_zone', 'zone'),
      required('new_time_zone', 'zone'),
      required('scope', 'code'),
      required('affected_transactions', 'integer'),
      required('changed_at', 'instant'),
    ],
    ['changed_at'],
  ),
  holiday_settings: define(
    'register',
    [
      optional('state_code', 'code'),
      optional('municipality_code', 'code'),
      updatedAt,
    ],
    ['updated_at'],
  ),
  declared_holidays: define(
    'register',
    [
      id,
      required('name', 'text'),
      required('month', 'integer'),
      required('day', 'integer'),
      optional('year', 'integer'),
      createdAt,
    ],
    ['created_at'],
  ),
  notification_preferences: define(
    'register',
    [
      required('negative_balance', 'boolean'),
      required('card_invoice', 'boolean'),
      required('obligation', 'boolean'),
      required('goal', 'boolean'),
      updatedAt,
    ],
    ['updated_at'],
  ),
  manual_exchange_quotes: define(
    'register',
    [
      required('quote_id', 'uuid'),
      required('quote_version', 'integer'),
      required('source_currency', 'code'),
      required('target_currency', 'code'),
      required('rate', 'decimal'),
      required('source', 'text'),
      required('effective_at', 'instant'),
      required('recorded_at', 'instant'),
    ],
    ['quote_id', 'quote_version'],
  ),
  counterparties: define(
    'register',
    [
      id,
      required('name', 'text'),
      required('type', 'code'),
      optional('email', 'text'),
      optional('phone', 'text'),
      optional('document_masked', 'text'),
      optional('notes', 'text'),
      required('status', 'code'),
      optionalReference('merged_into_id', 'counterparties'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
    ['counterparties'],
  ),
  categories: define(
    'register',
    [
      id,
      required('name', 'text'),
      optionalReference('parent_category_id', 'categories'),
      optional('archived_at', 'instant'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
    ['categories'],
  ),
  tags: define(
    'register',
    [
      id,
      required('name', 'text'),
      optional('archived_at', 'instant'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  cost_centers: define(
    'register',
    [
      id,
      required('name', 'text'),
      optional('archived_at', 'instant'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  accounts: define(
    'register',
    [
      id,
      required('name', 'text'),
      optional('description', 'text'),
      optional('institution', 'text'),
      optional('agency', 'text'),
      required('type', 'code'),
      required('initial_balance', 'money'),
      optional('color', 'text'),
      optional('icon', 'text'),
      required('lifecycle', 'code'),
      optional('archived_at', 'instant'),
      optional('trashed_at', 'instant'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
    ['accounts'],
  ),
  account_reserves: define(
    'register',
    [
      reference('account_id', 'accounts'),
      required('amount', 'money'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
    ['accounts'],
  ),
  credit_cards: define(
    'register',
    [
      id,
      reference('payment_account_id', 'accounts'),
      required('name', 'text'),
      required('brand', 'text'),
      required('limit', 'money'),
      required('closing_day', 'integer'),
      required('due_day', 'integer'),
      required('closing_boundary', 'code'),
      required('attention_days', 'integer'),
      createdAt,
    ],
    ['created_at'],
    ['accounts'],
  ),
  import_mapping_templates: define(
    'register',
    [
      id,
      required('name', 'text'),
      required('format', 'code'),
      required('mapping', 'document'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  import_batches: define(
    'register',
    [
      id,
      reference('account_id', 'accounts'),
      required('file_name', 'text'),
      required('format', 'code'),
      required('status', 'code'),
      optional('failure_code', 'code'),
      required('currency', 'code'),
      required('total_rows', 'integer'),
      required('valid_rows', 'integer'),
      required('invalid_rows', 'integer'),
      optional('mapping', 'document'),
      createdAt,
      updatedAt,
      optional('confirmed_at', 'instant'),
      optional('discarded_at', 'instant'),
      optional('reversed_at', 'instant'),
    ],
    ['created_at'],
    ['accounts'],
  ),
  transactions: define(
    'movement',
    [
      id,
      reference('account_id', 'accounts'),
      required('kind', 'code'),
      required('nature', 'code'),
      required('amount', 'money'),
      optional('description', 'text'),
      optional('observations', 'text'),
      optionalReference('counterparty_id', 'counterparties'),
      optional('counterparty_name', 'text'),
      optionalReference('category_id', 'categories'),
      optionalReference('subcategory_id', 'categories'),
      optionalReference('cost_center_id', 'cost_centers'),
      required('tag_ids', 'uuid_list', { references: 'tags' }),
      required('occurred_at', 'instant', { zoneField: 'time_zone' }),
      required('civil_date', 'date'),
      required('time_zone', 'zone'),
      required('subscription', 'boolean'),
      optionalReference('import_batch_id', 'import_batches'),
      optional('external_id', 'text'),
      required('lifecycle', 'code'),
      optional('archived_at', 'instant'),
      optional('trashed_at', 'instant'),
      createdAt,
      updatedAt,
    ],
    ['occurred_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  transfers: define(
    'movement',
    [
      id,
      reference('source_transaction_id', 'transactions'),
      reference('destination_transaction_id', 'transactions'),
      createdAt,
    ],
    ['created_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  balance_adjustments: define(
    'movement',
    [
      id,
      reference('account_id', 'accounts'),
      reference('transaction_id', 'transactions'),
      required('previous_balance', 'money'),
      required('reported_balance', 'money'),
      required('difference', 'money'),
      required('justification', 'text'),
      createdAt,
    ],
    ['created_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  refund_links: define(
    'movement',
    [
      id,
      reference('expense_transaction_id', 'transactions'),
      reference('entry_transaction_id', 'transactions'),
      required('kind', 'code'),
      optionalReference('compensates_refund_id', 'refund_links'),
      optional('reason', 'text'),
      createdAt,
    ],
    ['created_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  card_purchases: define(
    'movement',
    [
      id,
      reference('card_id', 'credit_cards'),
      optionalReference('category_id', 'categories'),
      required('amount', 'money'),
      required('description', 'text'),
      optional('external_id', 'text'),
      required('occurred_at', 'instant'),
      required('cycle_closes_on', 'date'),
      required('posted_after_close', 'boolean'),
      createdAt,
    ],
    ['occurred_at'],
    ['period', 'accounts', 'categories'],
  ),
  card_installment_plans: define(
    'movement',
    [
      id,
      reference('card_id', 'credit_cards'),
      reference('purchase_id', 'card_purchases'),
      optionalReference('renegotiated_from_id', 'card_installment_plans'),
      required('calculation_version', 'integer'),
      required('installment_count', 'integer'),
      ...interestTerms,
      required('principal', 'money'),
      required('interest', 'money'),
      required('total', 'money'),
      required('status', 'code'),
      createdAt,
    ],
    ['created_at'],
    ['period', 'accounts', 'categories'],
  ),
  card_installments: define(
    'movement',
    [
      id,
      reference('plan_id', 'card_installment_plans'),
      reference('card_id', 'credit_cards'),
      required('number', 'integer'),
      required('amount', 'money'),
      required('principal', 'money'),
      required('interest', 'money'),
      required('cycle_closes_on', 'date'),
    ],
    ['plan_id', 'number'],
    ['period', 'accounts', 'categories'],
  ),
  card_installment_plan_changes: define(
    'movement',
    [
      id,
      reference('plan_id', 'card_installment_plans'),
      required('sequence', 'integer'),
      required('kind', 'code'),
      optional('effective_cycle_closes_on', 'date'),
      optional('amount', 'money'),
      optional('discount', 'money'),
      optionalReference('new_plan_id', 'card_installment_plans'),
      optionalReference('reversed_change_id', 'card_installment_plan_changes'),
      optional('reason', 'text'),
      required('recorded_at', 'instant'),
    ],
    ['plan_id', 'sequence'],
    ['period', 'accounts', 'categories'],
  ),
  card_invoices: define(
    'movement',
    [
      id,
      reference('card_id', 'credit_cards'),
      required('closes_on', 'date'),
      required('first_purchase_date', 'date'),
      required('last_purchase_date', 'date'),
      required('scheduled_due_on', 'date'),
      required('due_on', 'date'),
      required('closing_boundary', 'code'),
      required('configuration_pending', 'boolean'),
      required('holiday_dataset_version', 'text'),
      required('time_zone', 'zone'),
      required('currency', 'code'),
      required('status', 'code'),
      optional('closed_at', 'instant', { zoneField: 'time_zone' }),
      optional('closed_total', 'money'),
      createdAt,
    ],
    ['closes_on'],
    ['period', 'accounts'],
  ),
  invoice_settlements: define(
    'movement',
    [
      id,
      reference('card_id', 'credit_cards'),
      reference('invoice_id', 'card_invoices'),
      required('invoice_closes_on', 'date'),
      reference('account_id', 'accounts'),
      reference('transaction_id', 'transactions'),
      required('amount', 'money'),
      required('paid_at', 'instant'),
      createdAt,
    ],
    ['paid_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  loans: define(
    'movement',
    [
      id,
      required('direction', 'code'),
      optionalReference('counterparty_id', 'counterparties'),
      required('description', 'text'),
      required('principal', 'money'),
      required('contracted_on', 'date'),
      required('first_due_on', 'date'),
      required('installment_count', 'integer'),
      ...interestTerms,
      required('profile', 'code'),
      optional('declared_amounts', 'document'),
      optional('late_fee_percent', 'decimal'),
      required('business_day_rule', 'code'),
      required('allocation_order', 'code_list'),
      required('calculation_version', 'integer'),
      optionalReference('renegotiated_from_id', 'loans'),
      createdAt,
    ],
    ['contracted_on', 'created_at'],
    ['period', 'counterparties'],
  ),
  loan_installments: define(
    'movement',
    [
      reference('loan_id', 'loans'),
      required('number', 'integer'),
      required('scheduled_due_on', 'date'),
      required('due_on', 'date'),
      required('amount', 'money'),
      required('principal', 'money'),
      required('interest', 'money'),
    ],
    ['loan_id', 'number'],
    ['period', 'counterparties'],
  ),
  loan_events: define(
    'movement',
    [
      id,
      reference('loan_id', 'loans'),
      required('sequence', 'integer'),
      required('kind', 'code'),
      optional('occurred_on', 'date'),
      optional('amount', 'money'),
      optional('discount', 'money'),
      optional('declared_fee', 'money'),
      optional('allocation_order', 'code_list'),
      optional('excess', 'code'),
      optionalReference('reversed_event_id', 'loan_events'),
      optional('reason', 'text'),
      optionalReference('new_loan_id', 'loans'),
      required('recorded_at', 'instant'),
    ],
    ['loan_id', 'sequence'],
    ['period', 'counterparties'],
  ),
  goals: define(
    'register',
    [
      id,
      required('name', 'text'),
      required('target', 'money'),
      required('initial', 'money'),
      optional('deadline', 'date'),
      required('mode', 'code'),
      required('lifecycle', 'code'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  goal_account_links: define(
    'register',
    [
      reference('goal_id', 'goals'),
      reference('account_id', 'accounts'),
      required('position', 'integer'),
      required('share_kind', 'code'),
      optional('share', 'money'),
    ],
    ['goal_id', 'position'],
    ['accounts'],
  ),
  goal_contributions: define(
    'movement',
    [
      reference('source_transaction_id', 'transactions'),
      reference('goal_id', 'goals'),
      required('position', 'integer'),
      required('amount', 'money'),
      createdAt,
      updatedAt,
    ],
    ['created_at', 'source_transaction_id', 'position'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  budgets: define(
    'register',
    [
      id,
      required('name', 'text'),
      required('dimension_kind', 'code'),
      optionalReference('category_id', 'categories'),
      optionalReference('cost_center_id', 'cost_centers'),
      optionalReference('account_id', 'accounts'),
      required('currency', 'code'),
      required('lifecycle', 'code'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  budget_limits: define(
    'register',
    [
      reference('budget_id', 'budgets'),
      required('effective_from', 'month'),
      required('limit', 'money'),
    ],
    ['budget_id', 'effective_from'],
  ),
  investments: define(
    'register',
    [
      id,
      required('type', 'code'),
      required('institution', 'text'),
      required('name', 'text'),
      optional('code', 'text'),
      required('currency', 'code'),
      required('start_date', 'date'),
      optional('maturity_date', 'date'),
      optional('rate_indexer', 'code'),
      optional('rate_percent', 'decimal'),
      required('liquidity_kind', 'code'),
      optional('liquidity_days', 'integer'),
      required('lifecycle', 'code'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  investment_events: define(
    'movement',
    [
      id,
      reference('investment_id', 'investments'),
      required('kind', 'code'),
      required('amount', 'money'),
      optional('quantity', 'decimal'),
      optional('unit_price', 'money'),
      required('occurred_at', 'instant', { zoneField: 'time_zone' }),
      required('occurred_on', 'date'),
      required('time_zone', 'zone'),
      optionalReference('account_id', 'accounts'),
      optionalReference('transaction_id', 'transactions'),
      optional('note', 'text'),
      required('lifecycle', 'code'),
      createdAt,
      updatedAt,
    ],
    ['occurred_at'],
    ['period', 'accounts'],
  ),
  investment_current_values: define(
    'register',
    [
      reference('investment_id', 'investments'),
      required('amount', 'money'),
      required('reference_date', 'date'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  recurrence_rules: define(
    'register',
    [
      id,
      required('start_on', 'date'),
      required('time_zone', 'zone'),
      required('lifecycle', 'code'),
      optional('ended_on', 'date'),
      createdAt,
      updatedAt,
    ],
    ['created_at'],
  ),
  recurrence_rule_versions: define(
    'register',
    [
      reference('rule_id', 'recurrence_rules'),
      required('rule_version', 'integer'),
      required('effective_from', 'date'),
      required('status', 'code'),
      ...plannedTerms,
      required('subscription', 'boolean'),
      required('frequency', 'code'),
      required('interval_count', 'integer'),
      optional('custom_unit', 'code'),
      optional('end_on', 'date'),
      optional('occurrence_count', 'integer'),
      required('missing_day_policy', 'code'),
      createdAt,
    ],
    ['rule_id', 'rule_version'],
  ),
  forecast_events: define(
    'movement',
    [
      id,
      ...plannedTerms,
      optional('due_on', 'date'),
      optional('due_at', 'instant', { zoneField: 'time_zone' }),
      required('time_zone', 'zone'),
      required('lifecycle', 'code'),
      optional('archived_at', 'instant'),
      optional('trashed_at', 'instant'),
      createdAt,
      updatedAt,
    ],
    ['due_on', 'created_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  forecast_occurrence_resolutions: define(
    'movement',
    [
      id,
      required('source', 'code'),
      optionalReference('rule_id', 'recurrence_rules'),
      optional('rule_version', 'integer'),
      optional('scheduled_on', 'date'),
      optionalReference('forecast_event_id', 'forecast_events'),
      required('state', 'code'),
      optional('rescheduled_on', 'date'),
      optionalReference('replaced_by_id', 'forecast_occurrence_resolutions'),
      optionalReference('transaction_id', 'transactions'),
      required('projected', 'document'),
      optional('undone_at', 'instant'),
      createdAt,
    ],
    ['created_at'],
    ['period', 'accounts', 'categories', 'counterparties'],
  ),
  forecast_scenarios: define(
    'register',
    [
      id,
      required('name', 'text'),
      required('scenario_version', 'integer'),
      required('from', 'date'),
      required('to', 'date'),
      required('hypotheses', 'document'),
      required('base_totals', 'document'),
      createdAt,
    ],
    ['created_at'],
    [],
    DOCUMENT_PAGE_SIZE,
  ),
  forecast_scenario_revisions: define(
    'register',
    [
      reference('scenario_id', 'forecast_scenarios'),
      required('scenario_version', 'integer'),
      required('hypotheses', 'document'),
      createdAt,
    ],
    ['scenario_id', 'scenario_version'],
    [],
    DOCUMENT_PAGE_SIZE,
  ),
};

/**
 * Date the period filter compares, for every set that has the filter. Each
 * record has its own rule; parents outside the period come by reference. A
 * path such as `transaction_id.civil_date` reads the related record. With
 * `any` one matching date is enough; with `first` only the first one that is
 * not null counts. Instants use the zone of the record or of the export.
 */
export type ExportPeriodDate = Readonly<{
  match: 'any' | 'first';
  fields: readonly string[];
}>;

const by = (...fields: readonly string[]): ExportPeriodDate => ({
  fields,
  match: 'first',
});

export const EXPORT_PERIOD_DATES: Readonly<
  Partial<Record<ExportSetName, ExportPeriodDate>>
> = {
  balance_adjustments: by('transaction_id.civil_date'),
  card_installment_plan_changes: by('recorded_at'),
  card_installment_plans: by('purchase_id.occurred_at'),
  card_installments: by('cycle_closes_on'),
  card_invoices: by('closes_on'),
  card_purchases: by('occurred_at'),
  forecast_events: by('due_on'),
  forecast_occurrence_resolutions: by('scheduled_on', 'projected.scheduled_on'),
  goal_contributions: by('source_transaction_id.civil_date'),
  investment_events: by('occurred_on'),
  invoice_settlements: by('transaction_id.civil_date'),
  loan_events: by('occurred_on', 'recorded_at'),
  loan_installments: by('due_on'),
  loans: by('contracted_on'),
  refund_links: {
    fields: [
      'expense_transaction_id.civil_date',
      'entry_transaction_id.civil_date',
    ],
    match: 'any',
  },
  transactions: by('civil_date'),
  transfers: {
    fields: [
      'source_transaction_id.civil_date',
      'destination_transaction_id.civil_date',
    ],
    match: 'any',
  },
};

/**
 * Last column of every set: why the record is in the file. A `reference`
 * record is outside the filters and is present only so relations resolve; a
 * sum of the filtered data must use the `selected` ones.
 */
export const EXPORT_INCLUSION_FIELD = 'inclusion' as const;
export const exportInclusions = ['selected', 'reference'] as const;
export type ExportInclusion = (typeof exportInclusions)[number];

export function isExportSetName(value: unknown): value is ExportSetName {
  return EXPORT_SETS.some((set) => set === value);
}

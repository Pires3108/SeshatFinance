import { readdir, readFile } from 'node:fs/promises';

import { EXPORT_CONTRACT, EXPORT_SETS } from '@seshat/application';
import type { ExportRecordState, ExportSetName } from '@seshat/application';
import { describe, expect, it } from 'vitest';

import type { PrismaReadClient } from '../prisma/prisma-read-client.js';
import { exportSetReaders } from './prisma-export-snapshot-reader.js';

type Columns = Readonly<{
  /** Columns published under another name. */
  renamed?: Readonly<Record<string, string>>;
  /** Columns left out on purpose, with the reason. */
  omitted?: Readonly<Record<string, string>>;
}>;

/**
 * Decision for every table (ADR-060). This test fails for a new model, and
 * for a new column of a model that is exported alone or inside another set,
 * until someone exports it or writes down why it stays out. The columns of
 * an excluded model are not watched: it is excluded as a whole.
 */
type Treatment =
  | (Columns & Readonly<{ set: ExportSetName }>)
  | (Columns & Readonly<{ insideSet: ExportSetName; reason: string }>)
  | Readonly<{ excluded: string }>;

/** Money amounts carry the scale; a currency alone is only its ISO code. */
const currencyAlone = {
  currency_minor_unit_scale: 'implied by the ISO code; no amount beside it',
};
const versionControl = { version: 'optimistic concurrency control' };

const treatments: Readonly<Record<string, Treatment>> = {
  Counterparty: {
    omitted: {
      ...versionControl,
      anonymized_at: 'only eliminated records have it',
      eliminated_at: 'only eliminated records have it',
      legal_hold: 'internal retention control',
    },
    renamed: { document: 'document_masked' },
    set: 'counterparties',
  },
  RegistrationIntent: { excluded: 'authentication state' },
  UserProfile: {
    omitted: {
      ...versionControl,
      id: 'identity of the holder, implied by the file',
      registration_confirmed: 'authentication state',
    },
    set: 'user_profile',
  },
  UserTimeZoneChange: { set: 'time_zone_changes' },
  BackgroundJob: { excluded: 'technical queue of the worker (ADR-053)' },
  ExportRequest: { excluded: 'the export request itself (ADR-062)' },
  ExportFileChunk: { excluded: 'temporary encrypted export file (ADR-062)' },
  NotificationMark: { excluded: 'technical control of notices (ADR-067)' },
  Notification: { excluded: 'notice kept for 90 days, not a record (ADR-067)' },
  NotificationLaunchOwner: {
    excluded: 'technical control of the first check (ADR-068)',
  },
  NotificationPreferences: {
    omitted: versionControl,
    set: 'notification_preferences',
  },
  NotificationPreferenceChange: { excluded: 'audit (ADR-067)' },
  UserSession: { excluded: 'session secret' },
  SecurityEvent: { excluded: 'security audit (ADR-065)' },
  FamilyGroup: { excluded: 'shared with other people; RII-022 is open' },
  FamilyGroupMembership: {
    excluded: 'data of other people; RII-022 is open',
  },
  Account: {
    omitted: versionControl,
    renamed: { type_key: 'type' },
    set: 'accounts',
  },
  CreditCard: { omitted: versionControl, set: 'credit_cards' },
  Transaction: {
    omitted: {
      ...versionControl,
      eliminated_at: 'eliminated records never leave',
    },
    renamed: { is_subscription: 'subscription' },
    set: 'transactions',
  },
  TransactionIdempotency: { excluded: 'technical control' },
  IdempotencyRecord: { excluded: 'technical control' },
  TransactionRevision: { excluded: 'audit trail of edits' },
  RefundLink: {
    omitted: {
      idempotency_key: 'technical control',
      request_fingerprint: 'technical control',
    },
    set: 'refund_links',
  },
  Transfer: { set: 'transfers' },
  BalanceAdjustment: { set: 'balance_adjustments' },
  FinancialAuditEvent: { excluded: 'audit' },
  FinancialAuditChainHead: { excluded: 'audit' },
  ManualExchangeQuoteVersion: {
    omitted: {
      author_id: 'identity of the holder',
      command_type: 'technical control',
      idempotency_key: 'technical control',
    },
    renamed: {
      source_currency_code: 'source_currency',
      target_currency_code: 'target_currency',
      version: 'quote_version',
    },
    set: 'manual_exchange_quotes',
  },
  Category: { omitted: versionControl, set: 'categories' },
  CategoryCatalogInstallation: { excluded: 'technical control' },
  Tag: { omitted: versionControl, set: 'tags' },
  CostCenter: { omitted: versionControl, set: 'cost_centers' },
  TransactionTag: {
    insideSet: 'transactions',
    omitted: { created_at: 'when the tag was assigned; not a financial fact' },
    reason: 'the tag_ids list of the transaction',
    renamed: { tag_id: 'tag_ids', transaction_id: 'id' },
  },
  UserHolidaySettings: { set: 'holiday_settings' },
  UserDeclaredHoliday: { set: 'declared_holidays' },
  CardPurchase: { set: 'card_purchases' },
  CardInstallmentPlan: { set: 'card_installment_plans' },
  CardInstallment: { set: 'card_installments' },
  CardInvoice: { omitted: versionControl, set: 'card_invoices' },
  InvoiceSettlement: { set: 'invoice_settlements' },
  Loan: { set: 'loans' },
  LoanInstallment: { set: 'loan_installments' },
  LoanEvent: { set: 'loan_events' },
  CardInstallmentPlanChange: { set: 'card_installment_plan_changes' },
  Goal: { omitted: versionControl, set: 'goals' },
  GoalAccountLink: { set: 'goal_account_links' },
  AccountReserve: { omitted: versionControl, set: 'account_reserves' },
  GoalContributionSource: {
    insideSet: 'goal_contributions',
    omitted: { ...versionControl, author_id: 'identity of the holder' },
    reason: 'its instants go with each contribution',
  },
  GoalContribution: { set: 'goal_contributions' },
  Budget: {
    omitted: { ...versionControl, ...currencyAlone },
    // One typed relation per dimension: category, cost center or account.
    renamed: { currency_code: 'currency', dimension_id: 'category_id' },
    set: 'budgets',
  },
  BudgetLimitVersion: { set: 'budget_limits' },
  Investment: {
    omitted: { ...versionControl, ...currencyAlone },
    renamed: { currency_code: 'currency' },
    set: 'investments',
  },
  InvestmentEvent: { omitted: versionControl, set: 'investment_events' },
  InvestmentCurrentValue: {
    omitted: versionControl,
    set: 'investment_current_values',
  },
  RecurrenceRule: { omitted: versionControl, set: 'recurrence_rules' },
  RecurrenceRuleVersion: {
    renamed: { is_subscription: 'subscription' },
    set: 'recurrence_rule_versions',
  },
  ForecastEvent: { omitted: versionControl, set: 'forecast_events' },
  ForecastOccurrenceResolution: {
    omitted: versionControl,
    renamed: { projected_snapshot: 'projected' },
    set: 'forecast_occurrence_resolutions',
  },
  ForecastScenario: {
    omitted: { base_version: 'technical fingerprint of the projection' },
    renamed: { from_date: 'from', to_date: 'to', version: 'scenario_version' },
    set: 'forecast_scenarios',
  },
  ForecastScenarioRevision: {
    renamed: { version: 'scenario_version' },
    set: 'forecast_scenario_revisions',
  },
  ImportBatch: {
    omitted: {
      ...versionControl,
      ...currencyAlone,
      content_sha256: 'technical fingerprint of the original file',
      document: 'PDF pages to check in the preview, before confirming',
      mapping_template_id: 'no foreign key; the mapping itself is exported',
    },
    renamed: { currency_code: 'currency' },
    set: 'import_batches',
  },
  ImportStagedRow: {
    excluded: 'preview outside the ledger (INV-030)',
  },
  ImportMappingTemplate: {
    omitted: versionControl,
    renamed: { column_map: 'mapping' },
    set: 'import_mapping_templates',
  },
};

/**
 * Every native state of the sets selected by state, and the export state it
 * counts as. `never` keeps the record out of every export.
 */
const states: Readonly<
  Partial<
    Record<
      ExportSetName,
      Readonly<{
        column: string;
        values: Readonly<Record<string, ExportRecordState | 'never'>>;
      }>
    >
  >
> = {
  accounts: {
    column: 'lifecycle',
    values: { active: 'active', archived: 'archived', trashed: 'trashed' },
  },
  budgets: {
    column: 'lifecycle',
    values: { active: 'active', archived: 'archived' },
  },
  counterparties: {
    column: 'status',
    values: {
      active: 'active',
      eliminated: 'never',
      inactive: 'archived',
      merged: 'archived',
    },
  },
  forecast_events: {
    column: 'lifecycle',
    values: { active: 'active', archived: 'archived', trashed: 'trashed' },
  },
  goals: {
    column: 'lifecycle',
    values: { active: 'active', archived: 'archived', paused: 'active' },
  },
  investment_events: {
    column: 'lifecycle',
    values: { active: 'active', trashed: 'trashed' },
  },
  investments: {
    column: 'lifecycle',
    values: { active: 'active', archived: 'archived', trashed: 'trashed' },
  },
  recurrence_rules: {
    column: 'lifecycle',
    values: { active: 'active', ended: 'active', trashed: 'trashed' },
  },
  transactions: {
    column: 'lifecycle',
    values: { active: 'active', archived: 'archived', trashed: 'trashed' },
  },
};

/** Exported as a value; they do not say if the record is in the trash. */
const valueOnlyStates: Readonly<Record<string, string>> = {
  'CardInstallmentPlan.status': 'progress of the plan',
  'CardInvoice.status': 'open or closed cycle',
  'ForecastOccurrenceResolution.state': 'the decision itself',
  'ImportBatch.status': 'progress of the import',
  'RecurrenceRuleVersion.status': 'pause of one version of the rule',
};

type Model = Readonly<{
  name: string;
  table: string;
  columns: readonly string[];
  /** Values of the columns typed by an enum of the schema. */
  enums: Readonly<Record<string, readonly string[]>>;
}>;

async function models(): Promise<readonly Model[]> {
  const schema = await readFile(
    new URL('../../prisma/schema.prisma', import.meta.url),
    'utf8',
  );
  const enums = new Map(
    [...schema.matchAll(/^enum (\w+) \{\r?\n(.*?)^\}/gmsu)].map(
      ([, name = '', body = '']) => [
        name,
        body.split(/\r?\n/u).flatMap((line) => {
          const value = /^ {2}(\w+)/u.exec(line)?.[1];
          return value === undefined ? [] : [value];
        }),
      ],
    ),
  );
  const blocks = [...schema.matchAll(/^model (\w+) \{\r?\n(.*?)^\}/gmsu)];
  const names = new Set(blocks.map(([, name = '']) => name));
  return blocks.map(([, name = '', body = '']) => {
    const fields = body.split(/\r?\n/u).flatMap((line) => {
      const [, field = '', type = ''] = /^ {2}(\w+)\s+(\w+)/u.exec(line) ?? [];
      if (field === '' || names.has(type)) return [];
      return [{ column: /@map\("(\w+)"\)/u.exec(line)?.[1] ?? field, type }];
    });
    return {
      columns: fields.map(({ column }) => column),
      enums: Object.fromEntries(
        fields.flatMap(({ column, type }) => {
          const values = enums.get(type);
          return values === undefined ? [] : [[column, values]];
        }),
      ),
      name,
      table: /@@map\("(\w+)"\)/u.exec(body)?.[1] ?? name,
    };
  });
}

/** Values a migration accepts in a text column; the last check wins. */
async function checkedValues(
  table: string,
  column: string,
): Promise<readonly string[]> {
  const folder = new URL('../../prisma/migrations/', import.meta.url);
  let values: readonly string[] = [];
  for (const name of (await readdir(folder)).sort()) {
    if (!/^\d/u.test(name)) continue;
    const sql = await readFile(
      new URL(`${name}/migration.sql`, folder),
      'utf8',
    );
    for (const statement of sql.split(/;\s*$/mu)) {
      if (
        !new RegExp(`(?:CREATE|ALTER) TABLE "?${table}"?\\s`, 'u').test(
          statement,
        )
      )
        continue;
      const list = new RegExp(`"${column}" IN \\(([^)]*)\\)`, 'u').exec(
        statement,
      )?.[1];
      const found =
        list === undefined
          ? [...statement.matchAll(new RegExp(`"${column}" = '([^']+)'`, 'gu'))]
          : [...list.matchAll(/'([^']+)'/gu)];
      if (found.length > 0)
        values = [...new Set(found.map(([, value = '']) => value))];
    }
  }
  return values;
}

/** Native values a reader asks the database for in one export state. */
async function readValues(
  set: ExportSetName,
  column: string,
  state: ExportRecordState,
): Promise<readonly string[]> {
  let where: unknown = null;
  const table = {
    findMany: (query: Readonly<{ where: unknown }>): Promise<never[]> => {
      where = query.where;
      return Promise.resolve([]);
    },
  };
  await exportSetReaders[set](
    new Proxy({}, { get: () => table }) as PrismaReadClient,
    {
      after: null,
      criteria: null,
      keys: null,
      limit: 1,
      ownerId: 'synthetic',
      states: [state],
    },
  );
  return valuesOf(where, column);
}

function valuesOf(where: unknown, column: string): readonly string[] {
  if (typeof where !== 'object' || where === null) return [];
  return Object.entries(where).flatMap(([name, value]: [string, unknown]) => {
    // The state of a related record is not the state of the set.
    if (name === 'account') return [];
    if (name !== column) return valuesOf(value, column);
    return typeof value === 'object' && value !== null && 'in' in value
      ? (value.in as readonly string[])
      : [];
  });
}

const setOf = (treatment: Treatment | undefined): ExportSetName | null => {
  if (treatment === undefined || 'excluded' in treatment) return null;
  return 'set' in treatment ? treatment.set : treatment.insideSet;
};

describe('export coverage of the schema (ADR-060)', () => {
  it('decides the treatment of every model', async () => {
    expect((await models()).map(({ name }) => name).sort()).toEqual(
      Object.keys(treatments).sort(),
    );
  });

  it('reads every set of the contract from exactly one model', () => {
    const sets = Object.values(treatments).flatMap((treatment) =>
      'set' in treatment ? [treatment.set] : [],
    );
    expect(sets.sort()).toEqual([...EXPORT_SETS].sort());
  });

  it('publishes or justifies every column of an exported model', async () => {
    const problems: string[] = [];
    for (const { columns, name } of await models()) {
      const treatment = treatments[name];
      const set = setOf(treatment);
      if (treatment === undefined || 'excluded' in treatment || set === null)
        continue;
      const { omitted = {}, renamed = {} } = treatment;
      for (const column of [...Object.keys(omitted), ...Object.keys(renamed)])
        if (!columns.includes(column))
          problems.push(`${name}.${column} does not exist`);
      const fields = new Map(
        EXPORT_CONTRACT[set].fields.map((field) => [field.name, field.kind]),
      );
      const fieldOf = (column: string): string =>
        renamed[column] ?? column.replace(/_minor_units$/u, '');
      for (const column of columns) {
        // Never a column: the export is always of one holder.
        if (column === 'owner_id') continue;
        if (omitted[column] !== undefined) {
          if ('set' in treatment && fields.has(column))
            problems.push(`${name}.${column} is published`);
          continue;
        }
        if (fields.has(fieldOf(column))) continue;
        // `x_currency_code` belongs to a published amount `x..._minor_units`.
        const prefix = /^(.*)currency_(?:code|minor_unit_scale)$/u.exec(
          column,
        )?.[1];
        const amounts =
          prefix === undefined
            ? []
            : columns.filter(
                (other) =>
                  other.startsWith(prefix) &&
                  other.endsWith('_minor_units') &&
                  fields.get(fieldOf(other)) === 'money',
              );
        if (amounts.length === 0) problems.push(`${name}.${column}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('maps every native state to an export state or to none', async () => {
    const declared = new Set<string>();
    for (const { columns, enums, name, table } of await models()) {
      const treatment = treatments[name];
      if (treatment === undefined || !('set' in treatment)) continue;
      const { set } = treatment;
      for (const column of ['lifecycle', 'status', 'state']) {
        if (!columns.includes(column)) continue;
        if (valueOnlyStates[`${name}.${column}`] !== undefined) continue;
        const values = states[set]?.values ?? {};
        expect(states[set]?.column, `${name}.${column}`).toBe(column);
        expect(Object.keys(values).sort(), `${name}.${column}`).toEqual(
          [...(enums[column] ?? (await checkedValues(table, column)))].sort(),
        );
        declared.add(set);
        for (const state of ['active', 'archived', 'trashed'] as const)
          expect(
            [...(await readValues(set, column, state))].sort(),
            `${set} ${state}`,
          ).toEqual(
            Object.keys(values)
              .filter((value) => values[value] === state)
              .sort(),
          );
      }
    }
    expect([...declared].sort()).toEqual(Object.keys(states).sort());
  });
});

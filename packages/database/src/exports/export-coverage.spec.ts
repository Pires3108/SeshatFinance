import { readFile } from 'node:fs/promises';

import { EXPORT_CONTRACT, EXPORT_SETS } from '@seshat/application';
import type { ExportSetName } from '@seshat/application';
import { describe, expect, it } from 'vitest';

/**
 * Decision for every table (ADR-060). A new model or column fails this test
 * until someone exports it or writes down why it stays out.
 */
type Treatment =
  | Readonly<{
      set: ExportSetName;
      /** Columns published under another name. */
      renamed?: Readonly<Record<string, string>>;
      /** Columns left out on purpose, with the reason. */
      omitted?: Readonly<Record<string, string>>;
    }>
  | Readonly<{ insideSet: ExportSetName; reason: string }>
  | Readonly<{ excluded: string }>;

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
  UserSession: { excluded: 'session secret' },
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
    reason: 'the tag_ids list of the transaction',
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
    reason: 'its instants go with each contribution',
  },
  GoalContribution: { set: 'goal_contributions' },
  Budget: {
    omitted: versionControl,
    // One typed relation per dimension: category, cost center or account.
    renamed: { dimension_id: 'category_id' },
    set: 'budgets',
  },
  BudgetLimitVersion: { set: 'budget_limits' },
  Investment: { omitted: versionControl, set: 'investments' },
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
      content_sha256: 'technical fingerprint of the original file',
      mapping_template_id: 'no foreign key; the mapping itself is exported',
    },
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

type Model = Readonly<{ name: string; columns: readonly string[] }>;

async function models(): Promise<readonly Model[]> {
  const schema = await readFile(
    new URL('../../prisma/schema.prisma', import.meta.url),
    'utf8',
  );
  const blocks = [...schema.matchAll(/^model (\w+) \{\r?\n(.*?)^\}/gmsu)];
  const names = new Set(blocks.map(([, name]) => name));
  return blocks.map(([, name = '', body = '']) => ({
    columns: body.split(/\r?\n/u).flatMap((line) => {
      const field = /^ {2}(\w+)\s+(\w+)/u.exec(line);
      if (field === null || names.has(field[2])) return [];
      return [/@map\("(\w+)"\)/u.exec(line)?.[1] ?? field[1] ?? ''];
    }),
    name,
  }));
}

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
    const missing: string[] = [];
    for (const { columns, name } of await models()) {
      const treatment = treatments[name];
      if (treatment === undefined || !('set' in treatment)) continue;
      const fields = new Set(
        EXPORT_CONTRACT[treatment.set].fields.map((field) => field.name),
      );
      for (const column of columns) {
        // Never a column: the export is always of one holder.
        if (column === 'owner_id') continue;
        // Money publishes the minor units and the currency as one value.
        if (/currency_(?:code|minor_unit_scale)$/u.test(column)) {
          if (treatment.renamed?.[column] === undefined) continue;
        }
        if (treatment.omitted?.[column] !== undefined) {
          expect(fields.has(column), `${name}.${column}`).toBe(false);
          continue;
        }
        const field =
          treatment.renamed?.[column] ?? column.replace(/_minor_units$/u, '');
        if (!fields.has(field)) missing.push(`${name}.${column}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

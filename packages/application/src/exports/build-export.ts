import type { Clock } from '../ports/clock.js';
import {
  EXPORT_CONTRACT,
  EXPORT_PERIOD_DATES,
  EXPORT_SCHEMA,
  EXPORT_SCHEMA_VERSION,
  type ExportFilterName,
  type ExportInclusion,
  type ExportPeriodDate,
  type ExportSetName,
} from './export-contract.js';
import {
  ExportContractViolationError,
  ExportFilterNotFoundError,
} from './export-errors.js';
import {
  checkedExportRecord,
  planExport,
  referencedKeys,
  referenceStates,
  skippingFilters,
  type ExportPlan,
  type ExportRelationCount,
  type PlannedExportSet,
} from './export-plan.js';
import type {
  ExportRecord,
  ExportSnapshotReader,
  ExportSource,
} from './export-ports.js';
import {
  activeExportFilters,
  exportRecordStates,
  parseExportSelection,
  type ExportRecordState,
  type ExportSelection,
  type ExportSelectionInput,
} from './export-selection.js';
import type { ExportValue } from './export-values.js';

/**
 * Most records of one export, counting the ones included by reference. It
 * covers the initial capacity of a holder (RNF-012: 100,000 transactions)
 * with room for the other sets, and bounds the plan kept in memory.
 */
export const MAX_EXPORT_RECORDS = 200_000;

export type ExportRow = Readonly<{
  inclusion: ExportInclusion;
  values: Readonly<Record<string, ExportValue>>;
}>;

export type ExportSetSummary = Readonly<{
  name: ExportSetName;
  /** False for a set present only because other records refer to it. */
  requested: boolean;
  fields: readonly string[];
  records: number;
  selected: number;
  referenced: number;
  /** Active filters this register set does not have. */
  filters_not_applied: readonly ExportFilterName[];
  /** Active filters no record of this movement set can match. */
  skipped_by_filters: readonly ExportFilterName[];
  /** What the period filter compares; null for a set without it. */
  period_date: ExportPeriodDate | null;
  omitted: readonly ExportRelationCount[];
  cleared: readonly ExportRelationCount[];
}>;

/** Metadata of an export; it goes in the JSON file and beside the CSVs. */
export type ExportManifest = Readonly<{
  schema: typeof EXPORT_SCHEMA;
  schema_version: typeof EXPORT_SCHEMA_VERSION;
  generated_at: string;
  time_zone: string;
  filters: Readonly<{
    sets: readonly ExportSetName[];
    from: string | null;
    to_exclusive: string | null;
    account_ids: readonly string[];
    category_ids: readonly string[];
    counterparty_ids: readonly string[];
    states: readonly ExportRecordState[];
  }>;
  sets: readonly ExportSetSummary[];
}>;

export type ExportDocumentSet = Readonly<{
  name: ExportSetName;
  /** Sorted currency codes by money or document field that has any. */
  currencies: Readonly<Record<string, readonly string[]>>;
  /** Rows in the canonical order, one bounded page at a time. */
  pages(): AsyncIterable<readonly ExportRow[]>;
}>;

/** An export ready to be written; valid only while its snapshot is open. */
export type ExportDocument = Readonly<{
  manifest: ExportManifest;
  sets: readonly ExportDocumentSet[];
}>;

/**
 * Builds the export of the authenticated holder (US-082, RN-045, INV-035).
 * Visibility is resolved when the export is generated: the selection, the
 * plan and every page come from one snapshot. The document is handed to
 * `consume` inside the snapshot and must be written before it returns.
 */
export class BuildExportUseCase {
  public constructor(
    private readonly snapshots: ExportSnapshotReader,
    private readonly clock: Clock,
    private readonly maxRecords: number = MAX_EXPORT_RECORDS,
  ) {}

  public async execute<Result>(
    actorId: string,
    input: ExportSelectionInput,
    consume: (document: ExportDocument) => Promise<Result>,
  ): Promise<Result> {
    const selection = parseExportSelection(input);
    return this.snapshots.withSnapshot(actorId, async (source) => {
      await assertOwnedFilters(source, selection, actorId);
      const generatedAt = this.clock.now();
      const plan = await planExport(
        source,
        selection,
        actorId,
        this.maxRecords,
      );
      return consume({
        manifest: manifestOf(selection, plan, generatedAt),
        sets: plan.sets.map((planned) => ({
          currencies: planned.currencies,
          name: planned.set,
          pages: () => readPages(source, plan, planned, selection, actorId),
        })),
      });
    });
  }
}

/** A selected id must be of the holder; the answer hides which one is not. */
async function assertOwnedFilters(
  source: ExportSource,
  selection: ExportSelection,
  actorId: string,
): Promise<void> {
  const filters = [
    ['accounts', selection.accountIds],
    ['categories', selection.categoryIds],
    ['counterparties', selection.counterpartyIds],
  ] as const;
  for (const [set, ids] of filters) {
    if (ids.length === 0) continue;
    const found = await source.readByKeys(set, ids, exportRecordStates);
    for (const record of found) checkedExportRecord(set, record, actorId);
    if (new Set(found.map(({ key }) => key)).size !== ids.length)
      throw new ExportFilterNotFoundError();
  }
}

async function* readPages(
  source: ExportSource,
  plan: ExportPlan,
  planned: PlannedExportSet,
  selection: ExportSelection,
  actorId: string,
): AsyncGenerator<readonly ExportRow[]> {
  const { set, entries } = planned;
  const { pageSize } = EXPORT_CONTRACT[set];
  for (let start = 0; start < entries.length; start += pageSize) {
    const page = entries.slice(start, start + pageSize);
    const records = new Map(
      (
        await source.readByKeys(
          set,
          page.map(({ key }) => key),
          referenceStates(selection),
        )
      ).map((record) => [record.key, record]),
    );
    yield page.map(({ key, selected }) => {
      const record = records.get(key);
      if (record === undefined)
        throw new ExportContractViolationError(set, 'planned record is gone');
      return {
        inclusion: selected ? 'selected' : 'reference',
        values: closedValues(
          set,
          checkedExportRecord(set, record, actorId),
          plan,
        ),
      };
    });
  }
}

/** Fields in contract order, without ids of records outside the export. */
function closedValues(
  set: ExportSetName,
  record: ExportRecord,
  plan: ExportPlan,
): Readonly<Record<string, ExportValue>> {
  const values: Record<string, ExportValue> = {};
  for (const field of EXPORT_CONTRACT[set].fields) {
    const value = record.values[field.name] ?? null;
    const target = field.references;
    if (target === null || value === null) {
      values[field.name] = value;
      continue;
    }
    const kept = referencedKeys(record, field).filter((key) =>
      plan.includes(target, key),
    );
    values[field.name] = field.kind === 'uuid_list' ? kept : (kept[0] ?? null);
  }
  return values;
}

function manifestOf(
  selection: ExportSelection,
  plan: ExportPlan,
  generatedAt: Date,
): ExportManifest {
  const active = activeExportFilters(selection);
  return {
    filters: {
      account_ids: selection.accountIds,
      category_ids: selection.categoryIds,
      counterparty_ids: selection.counterpartyIds,
      from: selection.from?.toString() ?? null,
      sets: selection.sets,
      states: selection.states,
      to_exclusive: selection.toExclusive?.toString() ?? null,
    },
    generated_at: generatedAt.toISOString(),
    schema: EXPORT_SCHEMA,
    schema_version: EXPORT_SCHEMA_VERSION,
    sets: plan.sets.map(({ cleared, entries, omitted, set }) => {
      const definition = EXPORT_CONTRACT[set];
      const requested = selection.sets.includes(set);
      const selected = entries.filter((entry) => entry.selected).length;
      return {
        cleared,
        fields: definition.fields.map((field) => field.name),
        filters_not_applied:
          requested && definition.nature === 'register'
            ? active.filter((filter) => !definition.filters.includes(filter))
            : [],
        name: set,
        omitted,
        period_date: EXPORT_PERIOD_DATES[set] ?? null,
        records: entries.length,
        referenced: entries.length - selected,
        requested,
        selected,
        skipped_by_filters: requested ? skippingFilters(set, active) : [],
      };
    }),
    time_zone: selection.timeZone,
  };
}

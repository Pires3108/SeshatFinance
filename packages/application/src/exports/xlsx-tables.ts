import type { ExportDocumentSet, ExportRow } from './build-export.js';
import {
  EXPORT_CONTRACT,
  type ExportField,
  type ExportSetName,
} from './export-contract.js';
import { ExportContractViolationError } from './export-errors.js';
import {
  isExportValue,
  type ExportFieldKind,
  type ExportJson,
  type ExportValue,
} from './export-values.js';
import { XLSX_SHEET_NAMES } from './xlsx-labels.js';

export type XlsxColumn = Readonly<{
  field: ExportField;
  /** Kind in the contract; `field.kind` is how the cell is written. */
  kind: ExportFieldKind;
  /**
   * Currencies of a money field in this export, one number column each; null
   * when its amounts are only text.
   */
  currencies: readonly string[] | null;
  /** Sheet with the records or items this column points to. */
  target: string | null;
}>;

/** A set of the export, or the items of a list some of its records hold. */
export type XlsxTable = Readonly<{
  code: string;
  name: string;
  columns: readonly XlsxColumn[];
  /** Can be read more than once while the snapshot is open. */
  rows(): AsyncIterable<ExportRow>;
}>;

type ItemParent = Readonly<{
  set: ExportSetName;
  /** Field of the set with the list. */
  field: string;
  /** Column of the item table by the parent field that fills it. */
  keys: Readonly<Record<string, string>>;
}>;

type ItemTable = Readonly<{
  code: string;
  name: string;
  parents: readonly ItemParent[];
  keys: readonly ExportField[];
  fields: readonly ExportField[];
  /** The rows repeat the same money, so no amount is a number to sum. */
  repeatsMoney?: true;
  /** Fields of one item; without it the item is an object with them. */
  read?: (item: ExportJson) => ExportJson;
}>;

const column = (
  name: string,
  kind: ExportFieldKind,
  options: Partial<ExportField> = {},
): ExportField => ({
  kind,
  name,
  nullable: false,
  references: null,
  zoneField: null,
  ...options,
});
const nullable = { nullable: true };
const position = column('position', 'integer');
const scenarioKeys = [
  column('scenario_id', 'uuid', { references: 'forecast_scenarios' }),
  column('scenario_version', 'integer'),
];

/**
 * Lists with no small bound: a scenario copies up to 5,000 occurrences and a
 * loan declares up to 420 amounts, while a cell holds 32,767 characters. Each
 * item is a row. The other structured fields have a fixed, small shape.
 */
export const XLSX_ITEM_TABLES: readonly ItemTable[] = [
  {
    code: 'loan_declared_amounts',
    fields: [column('amount', 'money')],
    keys: [column('loan_id', 'uuid', { references: 'loans' })],
    name: 'Valores declarados',
    parents: [
      { field: 'declared_amounts', keys: { loan_id: 'id' }, set: 'loans' },
    ],
    read: (amount) => ({ amount }),
  },
  {
    code: 'forecast_scenario_hypotheses',
    // The ids are a copy made with the scenario, not relations (ADR-060).
    fields: [
      column('occurrence_id', 'text'),
      column('source', 'code'),
      column('rule_id', 'uuid', nullable),
      column('rule_version', 'integer', nullable),
      column('event_id', 'uuid', nullable),
      column('kind', 'code'),
      column('amount', 'money'),
      column('description', 'text'),
      column('scheduled_on', 'date'),
      column('due_at', 'instant', { ...nullable, zoneField: 'time_zone' }),
      column('time_zone', 'zone'),
      column('account_id', 'uuid', nullable),
      column('category_id', 'uuid', nullable),
      column('subcategory_id', 'uuid', nullable),
      column('cost_center_id', 'uuid', nullable),
      column('counterparty_id', 'uuid', nullable),
      column('counterparty_name', 'text', nullable),
      column('mandatory', 'boolean'),
      column('subscription', 'boolean'),
      column('present', 'boolean'),
      column('recurrence', 'code'),
    ],
    keys: scenarioKeys,
    name: 'Hipóteses de cenários',
    parents: [
      {
        field: 'hypotheses',
        keys: { scenario_id: 'id', scenario_version: 'scenario_version' },
        set: 'forecast_scenarios',
      },
      {
        field: 'hypotheses',
        keys: {
          scenario_id: 'scenario_id',
          scenario_version: 'scenario_version',
        },
        set: 'forecast_scenario_revisions',
      },
    ],
    // The current version of a scenario is also stored as a revision.
    repeatsMoney: true,
  },
  {
    code: 'forecast_scenario_totals',
    fields: [column('income', 'money'), column('expense', 'money')],
    keys: scenarioKeys,
    name: 'Totais de cenários',
    parents: [
      {
        field: 'base_totals',
        keys: { scenario_id: 'id', scenario_version: 'scenario_version' },
        set: 'forecast_scenarios',
      },
    ],
    // Already sums, and scenarios of the same months copy the same forecast.
    repeatsMoney: true,
  },
];

/** The sets of the document in order, each list after its last parent. */
export function xlsxTables(
  sets: readonly ExportDocumentSet[],
): readonly XlsxTable[] {
  const present = new Map(sets.map((set) => [set.name, set]));
  return sets.flatMap((set) => [
    recordTable(set),
    ...XLSX_ITEM_TABLES.filter(
      ({ parents }) =>
        parents.filter((parent) => present.has(parent.set)).at(-1)?.set ===
        set.name,
    ).map((items) => itemTable(items, present)),
  ]);
}

function recordTable(set: ExportDocumentSet): XlsxTable {
  const { fields } = EXPORT_CONTRACT[set.name];
  const lists = new Map(
    XLSX_ITEM_TABLES.flatMap(({ name, parents }) =>
      parents
        .filter((parent) => parent.set === set.name)
        .map((parent) => [parent.field, name] as const),
    ),
  );
  return {
    code: set.name,
    columns: fields.map((field) => {
      const list = lists.get(field.name);
      return {
        currencies: set.currencies[field.name] ?? [],
        field: list === undefined ? field : { ...field, kind: 'text' },
        kind: field.kind,
        target: list ?? targetOf(field),
      };
    }),
    name: XLSX_SHEET_NAMES[set.name],
    rows: () => recordRows(set, lists),
  };
}

/** A list becomes a pointer such as `60 em "Hipóteses de cenários"`. */
async function* recordRows(
  set: ExportDocumentSet,
  lists: ReadonlyMap<string, string>,
): AsyncGenerator<ExportRow> {
  for await (const page of set.pages())
    for (const row of page) {
      if (lists.size === 0) {
        yield row;
        continue;
      }
      const values: Record<string, ExportValue> = { ...row.values };
      for (const [field, name] of lists) {
        const items = itemsOf(set.name, field, row.values);
        values[field] =
          items === null ? null : `${String(items.length)} em "${name}"`;
      }
      yield { inclusion: row.inclusion, values };
    }
}

function itemTable(
  items: ItemTable,
  present: ReadonlyMap<ExportSetName, ExportDocumentSet>,
): XlsxTable {
  const parents = items.parents.flatMap((parent) => {
    const set = present.get(parent.set);
    return set === undefined ? [] : [{ ...parent, set }];
  });
  const currencies =
    items.repeatsMoney === true
      ? null
      : [
          ...new Set(
            parents.flatMap(({ field, set }) => set.currencies[field] ?? []),
          ),
        ].sort();
  return {
    code: items.code,
    columns: [
      ...items.keys,
      column('source_set', 'code'),
      position,
      ...items.fields,
    ].map((field) => ({
      currencies: field.kind === 'money' ? currencies : [],
      field,
      kind: field.kind,
      target: targetOf(field),
    })),
    name: items.name,
    rows: async function* () {
      for (const { field, keys, set } of parents)
        for await (const page of set.pages())
          for (const { inclusion, values } of page) {
            const parentKeys = Object.fromEntries(
              Object.entries(keys).map(([name, from]) => [
                name,
                values[from] ?? null,
              ]),
            );
            for (const [index, item] of (
              itemsOf(set.name, field, values) ?? []
            ).entries())
              yield {
                inclusion,
                values: {
                  ...parentKeys,
                  position: index + 1,
                  source_set: set.name,
                  ...checkedItem(items, set.name, field, item),
                },
              };
          }
    },
  };
}

function targetOf({ references }: ExportField): string | null {
  return references === null ? null : XLSX_SHEET_NAMES[references];
}

function itemsOf(
  set: ExportSetName,
  field: string,
  values: ExportRow['values'],
): readonly ExportJson[] | null {
  const value: ExportValue = values[field] ?? null;
  if (value === null) return null;
  if (!Array.isArray(value))
    throw new ExportContractViolationError(set, `invalid ${field}`);
  return value as readonly ExportJson[];
}

/** An item with an unknown field is refused: it would be lost silently. */
function checkedItem(
  { fields, read }: ItemTable,
  set: ExportSetName,
  field: string,
  source: ExportJson,
): Readonly<Record<string, ExportJson>> {
  const item = read === undefined ? source : read(source);
  if (
    typeof item !== 'object' ||
    item === null ||
    Array.isArray(item) ||
    Object.keys(item).length !== fields.length
  )
    throw new ExportContractViolationError(set, `invalid ${field}`);
  const values = item as Readonly<Record<string, ExportJson>>;
  for (const { kind, name, nullable: optional } of fields) {
    const value = values[name];
    if (value === null ? !optional : !isExportValue(value, kind))
      throw new ExportContractViolationError(set, `invalid ${field}.${name}`);
  }
  return values;
}

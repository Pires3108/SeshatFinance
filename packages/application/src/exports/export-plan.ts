import {
  EXPORT_CONTRACT,
  EXPORT_SETS,
  type ExportField,
  type ExportFilterName,
  type ExportSetName,
} from './export-contract.js';
import {
  ExportContractViolationError,
  ExportTooLargeError,
} from './export-errors.js';
import type { ExportPage, ExportRecord, ExportSource } from './export-ports.js';
import {
  activeExportFilters,
  type ExportRecordState,
  type ExportSelection,
} from './export-selection.js';
import {
  isExportMoney,
  isExportValue,
  type ExportValue,
} from './export-values.js';

/** Keys looked up at a time to close the relations. */
const REFERENCE_CHUNK = 1000;

type Link = Readonly<{ field: ExportField; target: Node }>;

/** One record in memory: its key, order and links, never its values. */
interface Node {
  readonly set: ExportSetName;
  readonly key: string;
  order: string;
  links: readonly Link[];
  state: 'pending' | 'available' | 'unavailable';
  selected: boolean;
  included: boolean;
}

/**
 * Why a relation could not be closed: the record it names is in the trash
 * and the trash was not requested, or it was eliminated. The manifest does
 * not tell which one.
 */
export const EXPORT_RELATION_UNAVAILABLE = 'relation_unavailable' as const;

/** Records affected by a relation that could not be closed, by field. */
export type ExportRelationCount = Readonly<{
  field: string;
  reason: typeof EXPORT_RELATION_UNAVAILABLE;
  records: number;
}>;

export type PlannedExportSet = Readonly<{
  set: ExportSetName;
  /** Included keys in the canonical order, with the reason of each one. */
  entries: readonly Readonly<{ key: string; selected: boolean }>[];
  /** Selected records left out: a required relation is unavailable. */
  omitted: readonly ExportRelationCount[];
  /** Included records whose optional relation was written as null. */
  cleared: readonly ExportRelationCount[];
  /**
   * Sorted currency codes read in each money or document field that has any.
   * A currency of an omitted record may be here too.
   */
  currencies: Readonly<Record<string, readonly string[]>>;
}>;

export type ExportPlan = Readonly<{
  sets: readonly PlannedExportSet[];
  includes(set: ExportSetName, key: string): boolean;
}>;

/**
 * Decides which records an export holds before any of them is written: the
 * selected ones plus every record they refer to. Only keys, order and links
 * stay in memory, so the memory is bounded by `limit` and not by the content.
 */
export async function planExport(
  source: ExportSource,
  selection: ExportSelection,
  ownerId: string,
  limit: number,
): Promise<ExportPlan> {
  const graph = new ExportGraph(limit);
  const active = activeExportFilters(selection);
  for (const set of selection.sets) {
    const definition = EXPORT_CONTRACT[set];
    if (skippingFilters(set, active).length > 0) continue;
    let after: string | null = null;
    do {
      const page: ExportPage = await source.readPage(
        set,
        selection,
        after,
        definition.pageSize,
      );
      for (const record of page.records)
        graph.add(set, checkedExportRecord(set, record, ownerId), true);
      if (page.next !== null && page.next === after)
        throw new ExportContractViolationError(set, 'the page did not advance');
      after = page.next;
    } while (after !== null);
  }
  const states = referenceStates(selection);
  for (
    let next = graph.takePending();
    next !== null;
    next = graph.takePending()
  )
    for (let start = 0; start < next.keys.length;) {
      const size = Math.min(
        REFERENCE_CHUNK,
        EXPORT_CONTRACT[next.set].pageSize,
      );
      const keys = next.keys.slice(start, start + size);
      for (const record of await source.readByKeys(next.set, keys, states))
        graph.add(
          next.set,
          checkedExportRecord(next.set, record, ownerId),
          false,
        );
      graph.closeMissing(next.set, keys);
      start += size;
    }
  return graph.resolve(new Set(selection.sets));
}

/**
 * Active filters a movement set does not have. No record of the set can
 * match them, so the set is not read and the manifest says why it is empty.
 */
export function skippingFilters(
  set: ExportSetName,
  active: readonly ExportFilterName[],
): readonly ExportFilterName[] {
  const { filters, nature } = EXPORT_CONTRACT[set];
  return nature === 'movement'
    ? active.filter((filter) => !filters.includes(filter))
    : [];
}

/** Archived records always resolve a relation; the trash only on request. */
export function referenceStates(
  selection: ExportSelection,
): readonly ExportRecordState[] {
  return selection.states.includes('trashed')
    ? ['active', 'archived', 'trashed']
    : ['active', 'archived'];
}

/** Refuses a foreign record and any shape other than the contract. */
export function checkedExportRecord(
  set: ExportSetName,
  record: ExportRecord,
  ownerId: string,
): ExportRecord {
  if (record.ownerId !== ownerId)
    throw new ExportContractViolationError(set, 'record of another holder');
  const { fields } = EXPORT_CONTRACT[set];
  if (Object.keys(record.values).length !== fields.length)
    throw new ExportContractViolationError(set, 'unexpected fields');
  for (const field of fields) {
    const value = record.values[field.name];
    if (value === null ? !field.nullable : !isExportValue(value, field.kind))
      throw new ExportContractViolationError(set, `invalid ${field.name}`);
  }
  return record;
}

/** Ids a field refers to; empty for null. */
export function referencedKeys(
  record: ExportRecord,
  field: ExportField,
): readonly string[] {
  const value = record.values[field.name];
  if (typeof value === 'string') return [value];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

class ExportGraph {
  private readonly nodes = new Map<ExportSetName, Map<string, Node>>();
  private pending = new Map<ExportSetName, string[]>();
  private available = 0;
  private readonly currencies = new Map<
    ExportSetName,
    Map<string, Set<string>>
  >();

  public constructor(private readonly limit: number) {}

  public add(
    set: ExportSetName,
    record: ExportRecord,
    selected: boolean,
  ): void {
    const node = this.node(set, record.key);
    if (node.state === 'available') {
      if (selected && node.selected)
        throw new ExportContractViolationError(set, 'repeated record');
      node.selected ||= selected;
      return;
    }
    this.available += 1;
    if (this.available > this.limit) throw new ExportTooLargeError(this.limit);
    node.state = 'available';
    node.selected = selected;
    node.order = orderKey(set, record);
    const links: Link[] = [];
    for (const field of EXPORT_CONTRACT[set].fields) {
      if (field.references === null) continue;
      for (const key of referencedKeys(record, field))
        links.push({ field, target: this.reference(field.references, key) });
    }
    node.links = links;
    this.addCurrencies(set, record);
  }

  /** Keys referred to and not read yet, one set at a time. */
  public takePending(): Readonly<{
    set: ExportSetName;
    keys: readonly string[];
  }> | null {
    for (const set of EXPORT_SETS) {
      const waiting = this.pending.get(set);
      if (waiting === undefined) continue;
      this.pending.delete(set);
      const keys = waiting.filter(
        (key) => this.node(set, key).state === 'pending',
      );
      if (keys.length > 0) return { keys, set };
    }
    return null;
  }

  public closeMissing(set: ExportSetName, keys: readonly string[]): void {
    for (const key of keys) {
      const node = this.node(set, key);
      if (node.state === 'pending') node.state = 'unavailable';
    }
  }

  public resolve(requested: ReadonlySet<ExportSetName>): ExportPlan {
    const omitted = this.omitWithoutRequired();
    this.include();
    const sets: PlannedExportSet[] = [];
    for (const set of EXPORT_SETS) {
      const included = [...(this.nodes.get(set)?.values() ?? [])].filter(
        (node) => node.included,
      );
      if (included.length === 0 && !requested.has(set)) continue;
      included.sort(byOrder);
      sets.push({
        cleared: clearedOf(included),
        currencies: Object.fromEntries(
          [...(this.currencies.get(set) ?? [])].map(([field, codes]) => [
            field,
            [...codes].sort(),
          ]),
        ),
        entries: included.map(({ key, selected }) => ({ key, selected })),
        omitted: counts(omitted.get(set)),
        set,
      });
    }
    return {
      includes: (set, key) => this.nodes.get(set)?.get(key)?.included === true,
      sets,
    };
  }

  /**
   * A record whose required relation is unavailable cannot be interpreted,
   * so it leaves the export and may take its own dependents with it.
   */
  private omitWithoutRequired(): ReadonlyMap<
    ExportSetName,
    Map<string, number>
  > {
    const omitted = new Map<ExportSetName, Map<string, number>>();
    for (let changed = true; changed;) {
      changed = false;
      for (const [set, nodes] of this.nodes)
        for (const node of nodes.values()) {
          if (node.state !== 'available') continue;
          const broken = node.links.find(
            ({ field, target }) =>
              isRequiredLink(field) && target.state === 'unavailable',
          );
          if (broken === undefined) continue;
          node.state = 'unavailable';
          changed = true;
          if (!node.selected) continue;
          const fields = omitted.get(set) ?? new Map<string, number>();
          increment(fields, broken.field.name);
          omitted.set(set, fields);
        }
    }
    return omitted;
  }

  /** Marks the selected records and everything they reach. */
  private include(): void {
    const reached: Node[] = [];
    const reach = (node: Node): void => {
      if (node.included || node.state !== 'available') return;
      node.included = true;
      reached.push(node);
    };
    for (const nodes of this.nodes.values())
      for (const node of nodes.values()) if (node.selected) reach(node);
    for (let node = reached.pop(); node !== undefined; node = reached.pop())
      for (const { target } of node.links) reach(target);
  }

  private addCurrencies(set: ExportSetName, record: ExportRecord): void {
    for (const { kind, name } of EXPORT_CONTRACT[set].fields) {
      if (kind !== 'money' && kind !== 'document') continue;
      for (const currency of currenciesIn(record.values[name] ?? null)) {
        let fields = this.currencies.get(set);
        if (fields === undefined) {
          fields = new Map();
          this.currencies.set(set, fields);
        }
        const known = fields.get(name);
        if (known === undefined) fields.set(name, new Set([currency]));
        else known.add(currency);
      }
    }
  }

  private reference(set: ExportSetName, key: string): Node {
    const node = this.node(set, key);
    if (node.state === 'pending') {
      const waiting = this.pending.get(set);
      if (waiting === undefined) this.pending.set(set, [key]);
      else waiting.push(key);
    }
    return node;
  }

  private node(set: ExportSetName, key: string): Node {
    let nodes = this.nodes.get(set);
    if (nodes === undefined) {
      nodes = new Map<string, Node>();
      this.nodes.set(set, nodes);
    }
    let node = nodes.get(key);
    if (node === undefined) {
      node = {
        included: false,
        key,
        links: [],
        order: '',
        selected: false,
        set,
        state: 'pending',
      };
      nodes.set(key, node);
    }
    return node;
  }
}

/** Currency codes of an amount, or of every amount inside a document. */
function* currenciesIn(value: ExportValue): Generator<string> {
  if (typeof value !== 'object' || value === null) return;
  if (isExportMoney(value)) yield value.currency;
  else for (const inner of Object.values(value)) yield* currenciesIn(inner);
}

function isRequiredLink(field: ExportField): boolean {
  return !field.nullable && field.kind === 'uuid';
}

function clearedOf(nodes: readonly Node[]): readonly ExportRelationCount[] {
  const fields = new Map<string, number>();
  for (const node of nodes) {
    const names = new Set(
      node.links
        .filter(({ target }) => !target.included)
        .map(({ field }) => field.name),
    );
    for (const name of names) increment(fields, name);
  }
  return counts(fields);
}

function counts(
  fields: ReadonlyMap<string, number> | undefined,
): readonly ExportRelationCount[] {
  return [...(fields ?? [])]
    .map(([field, records]) => ({
      field,
      reason: EXPORT_RELATION_UNAVAILABLE,
      records,
    }))
    .sort((left, right) => compareText(left.field, right.field));
}

function increment(fields: Map<string, number>, name: string): void {
  fields.set(name, (fields.get(name) ?? 0) + 1);
}

/**
 * Text that sorts by code unit like the order fields: ISO dates and UTC
 * instants already do, and integers are padded. Nulls come first.
 */
function orderKey(set: ExportSetName, record: ExportRecord): string {
  return EXPORT_CONTRACT[set].order
    .map((name) => {
      const value = record.values[name];
      if (typeof value === 'number') return String(value).padStart(16, '0');
      return typeof value === 'string' ? value : '';
    })
    .join('\u0000');
}

function byOrder(left: Node, right: Node): number {
  return (
    compareText(left.order, right.order) || compareText(left.key, right.key)
  );
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

import type { ExportSetName } from './export-contract.js';
import type { ExportRecordState, ExportSelection } from './export-selection.js';
import type { ExportValue } from './export-values.js';

/** One record as its module publishes it to the export; never an ORM model. */
export type ExportRecord = Readonly<{
  /** Stable key inside the set: the id, or the parts of a composite key. */
  key: string;
  ownerId: string;
  /** Exactly the fields of the set in EXPORT_CONTRACT. */
  values: Readonly<Record<string, ExportValue>>;
}>;

export type ExportPage = Readonly<{
  records: readonly ExportRecord[];
  /** Where the next page starts, or null at the end of the set. */
  next: string | null;
}>;

/** The part of a selection a reader applies; the sets are chosen before. */
export type ExportCriteria = Omit<ExportSelection, 'sets'>;

/**
 * Reads the records of one holder from one consistent snapshot. Every method
 * is bound to that holder; eliminated records are never returned (INV-035).
 */
export interface ExportSource {
  /** Selected records in key order, at most `limit` at a time. */
  readPage(
    set: ExportSetName,
    criteria: ExportCriteria,
    after: string | null,
    limit: number,
  ): Promise<ExportPage>;
  /** The records with these keys in one of these states, in any order. */
  readByKeys(
    set: ExportSetName,
    keys: readonly string[],
    states: readonly ExportRecordState[],
  ): Promise<readonly ExportRecord[]>;
}

export interface ExportSnapshotReader {
  /**
   * Runs the work over one read-only snapshot of the holder's data. The
   * source is valid only until the returned promise settles.
   */
  withSnapshot<Result>(
    ownerId: string,
    work: (source: ExportSource) => Promise<Result>,
  ): Promise<Result>;
}

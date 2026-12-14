import {
  detectImportDuplicates,
  importsStagedRow,
  reconcileImportDuplicate,
  type Currency,
  type DuplicateTransactionRecord,
  type StagedRowDuplicate,
} from '@seshat/domain';

import type {
  ImportDuplicateRevision,
  StagedRowRecord,
} from './import-ports.js';

/**
 * The compared records changed between the review and the confirmation
 * (US-075): the confirmation writes nothing and the rows need review.
 */
export class ImportDuplicatesChangedError extends Error {
  public constructor(
    public readonly revisions: readonly ImportDuplicateRevision[],
  ) {
    super('Duplicate candidates changed since the review.');
    this.name = 'ImportDuplicatesChangedError';
  }
}

/** The row has no duplicate suspicion to decide on. */
export class ImportRowNotDuplicateError extends Error {
  public constructor() {
    super('The staged row is not a duplicate suspicion.');
    this.name = 'ImportRowNotDuplicateError';
  }
}

/**
 * Runs rule v1 over every staged row of a batch and returns the rows whose
 * duplicate state changes. A decision survives only when the evidence is
 * exactly the same (INV-031). Only rows the confirmation will record (not
 * excluded, not kept as the existing entry) can be a file-row candidate, so
 * `keep_existing` never drops both copies of a line.
 */
export function reviseImportDuplicates(
  rows: readonly StagedRowRecord[],
  candidates: readonly DuplicateTransactionRecord[],
  currency: Currency,
): ImportDuplicateRevision[] {
  const byNumber = new Map(rows.map((row) => [row.rowNumber, row]));
  const next = new Map<number, StagedRowDuplicate | null>();
  detectImportDuplicates(rows, candidates, currency.code, {
    recordable: (rowNumber, evidence) => {
      const row = byNumber.get(rowNumber);
      const state = reconcileImportDuplicate(row?.duplicate ?? null, evidence);
      next.set(rowNumber, state);
      return row !== undefined && !row.excluded && importsStagedRow(state);
    },
  });
  releaseOrphanedKeepExisting(rows, next);
  const revisions: ImportDuplicateRevision[] = [];
  for (const row of rows) {
    const previous = row.duplicate ?? null;
    const state = next.get(row.rowNumber) ?? null;
    if (state !== previous) {
      revisions.push({
        duplicate: state,
        rowId: row.id,
        rowNumber: row.rowNumber,
      });
    }
  }
  return revisions;
}

/**
 * Safety net: a row kept as the existing entry whose file-row candidate will
 * not be recorded goes back to undecided, so the line is never lost.
 */
function releaseOrphanedKeepExisting(
  rows: readonly StagedRowRecord[],
  next: Map<number, StagedRowDuplicate | null>,
): void {
  const byNumber = new Map(rows.map((row) => [row.rowNumber, row]));
  // Candidates are earlier rows: in row order, a released row is already
  // recordable when a later row checks it.
  const ordered = [...rows].sort((a, b) => a.rowNumber - b.rowNumber);
  for (const row of ordered) {
    const state = next.get(row.rowNumber) ?? null;
    if (state?.decision !== 'keep_existing') continue;
    const { candidate } = state.evidence;
    if (candidate.kind !== 'staged_row') continue;
    const other = byNumber.get(candidate.rowNumber);
    const recorded =
      other !== undefined &&
      !other.excluded &&
      importsStagedRow(next.get(candidate.rowNumber) ?? null);
    if (recorded) continue;
    next.set(row.rowNumber, {
      decidedAt: null,
      decidedBy: null,
      decision: null,
      evidence: state.evidence,
      reason: null,
    });
  }
}

/** Rows with the revisions applied. */
export function withImportDuplicates<Row extends StagedRowRecord>(
  rows: readonly Row[],
  revisions: readonly ImportDuplicateRevision[],
): Row[] {
  const byRow = new Map(
    revisions.map((revision) => [revision.rowId, revision]),
  );
  return rows.map((row) => {
    const revision = byRow.get(row.id);
    return revision === undefined
      ? row
      : { ...row, duplicate: revision.duplicate };
  });
}

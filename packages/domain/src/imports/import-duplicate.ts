import type { TransactionKind } from '../transactions/transaction.js';
import type { StagedRowSnapshot } from './staged-row.js';

/**
 * Assisted duplicate detection (US-075, RF-078, RN-039, INV-031). A match is
 * only a suspicion: the holder decides, and the rule that matched is stored
 * with a snapshot of the compared record so the decision can be explained.
 *
 * Rule v1, always inside one owner and one account:
 * - `exact`: the same external identifier (FITID, `id` column).
 * - `suspected`: same civil date, direction, amount, currency and
 *   normalized description; when both sides name a counterparty, the
 *   normalized names must match too.
 * Candidates are recorded entries of the account and earlier rows of the
 * same file. Exact beats suspected; recorded entries beat file rows.
 */
export const IMPORT_DUPLICATE_RULE_VERSION = 1;
export const IMPORT_DUPLICATE_REASON_MAX_LENGTH = 200;

export const importDuplicateStatuses = ['exact', 'suspected'] as const;
export type ImportDuplicateStatus = (typeof importDuplicateStatuses)[number];

/**
 * `keep_existing`: the row is not recorded (the staging row stays).
 * `import_new` and `keep_both`: the row is recorded and the compared record
 * is left untouched; Seshat never replaces or deletes the existing entry.
 */
export const importDuplicateDecisions = [
  'keep_existing',
  'import_new',
  'keep_both',
] as const;
export type ImportDuplicateDecision = (typeof importDuplicateDecisions)[number];

export const importDuplicateMatchFields = [
  'externalId',
  'occurredOn',
  'kind',
  'amount',
  'currency',
  'description',
  'counterpartyName',
] as const;
export type ImportDuplicateMatchField =
  (typeof importDuplicateMatchFields)[number];

/** The compared values of a candidate, as they were when compared. */
type CandidateValues = Readonly<{
  occurredOn: string | null;
  entryKind: TransactionKind | null;
  /** Unsigned decimal in the candidate currency. */
  amount: string | null;
  currencyCode: string;
  description: string | null;
  counterpartyName: string | null;
}>;

export type ImportDuplicateCandidate =
  | (CandidateValues &
      Readonly<{
        kind: 'transaction';
        id: string;
        /** Version and update instant: a later change voids the decision. */
        version: number;
        updatedAt: string;
      }>)
  | (CandidateValues & Readonly<{ kind: 'staged_row'; rowNumber: number }>);

export type ImportDuplicateEvidence = Readonly<{
  ruleVersion: number;
  status: ImportDuplicateStatus;
  matchedFields: readonly ImportDuplicateMatchField[];
  candidate: ImportDuplicateCandidate;
}>;

/** A staged row's suspicion and the holder's decision about it. */
export type StagedRowDuplicate = Readonly<{
  evidence: ImportDuplicateEvidence;
  decision: ImportDuplicateDecision | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  reason: string | null;
}>;

/** A recorded entry of the target account, read for comparison only. */
export type DuplicateTransactionRecord = Readonly<{
  id: string;
  occurredOn: string;
  kind: TransactionKind;
  amount: string;
  currencyCode: string;
  description: string | null;
  counterpartyName: string | null;
  externalId: string | null;
  version: number;
  updatedAt: string;
}>;

export type DuplicateProbeRow = Pick<
  StagedRowSnapshot,
  | 'rowNumber'
  | 'occurredOn'
  | 'kind'
  | 'amount'
  | 'description'
  | 'counterpartyName'
  | 'externalId'
>;

export class InvalidImportDuplicateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidImportDuplicateError';
  }
}

const combiningMarks = /\p{M}/gu;
const whitespace = /\s+/gu;

/** Case-, accent- and whitespace-insensitive text; null when empty. */
export function normalizeDuplicateText(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const text = value
    .normalize('NFKD')
    .replace(combiningMarks, '')
    .toLowerCase()
    .replace(whitespace, ' ')
    .trim();
  return text.length === 0 ? null : text;
}

type Comparable = Readonly<{
  occurredOn: string | null;
  kind: TransactionKind | null;
  amount: string | null;
  currencyCode: string;
  description: string | null;
  counterpartyName: string | null;
  externalId: string | null;
}>;

function suspectKey(value: Comparable): string | null {
  const description = normalizeDuplicateText(value.description);
  if (
    value.occurredOn === null ||
    value.kind === null ||
    value.amount === null ||
    description === null
  ) {
    return null;
  }
  return JSON.stringify([
    value.occurredOn,
    value.kind,
    value.amount,
    value.currencyCode,
    description,
  ]);
}

function counterpartiesCompatible(a: Comparable, b: Comparable): boolean {
  const left = normalizeDuplicateText(a.counterpartyName);
  const right = normalizeDuplicateText(b.counterpartyName);
  return left === null || right === null || left === right;
}

function matchedFields(
  row: Comparable,
  candidate: Comparable,
): ImportDuplicateMatchField[] {
  const same = (left: string | null, right: string | null): boolean =>
    left !== null && left === right;
  const fields: ImportDuplicateMatchField[] = [];
  if (same(row.externalId, candidate.externalId)) fields.push('externalId');
  if (same(row.occurredOn, candidate.occurredOn)) fields.push('occurredOn');
  if (same(row.kind, candidate.kind)) fields.push('kind');
  if (same(row.amount, candidate.amount)) fields.push('amount');
  if (row.currencyCode === candidate.currencyCode) fields.push('currency');
  if (
    same(
      normalizeDuplicateText(row.description),
      normalizeDuplicateText(candidate.description),
    )
  ) {
    fields.push('description');
  }
  if (
    same(
      normalizeDuplicateText(row.counterpartyName),
      normalizeDuplicateText(candidate.counterpartyName),
    )
  ) {
    fields.push('counterpartyName');
  }
  return fields;
}

function transactionCandidate(
  record: DuplicateTransactionRecord,
): ImportDuplicateCandidate {
  return {
    amount: record.amount,
    counterpartyName: record.counterpartyName,
    currencyCode: record.currencyCode,
    description: record.description,
    entryKind: record.kind,
    id: record.id,
    kind: 'transaction',
    occurredOn: record.occurredOn,
    updatedAt: record.updatedAt,
    version: record.version,
  };
}

function rowCandidate(
  row: Comparable & Readonly<{ rowNumber: number }>,
): ImportDuplicateCandidate {
  return {
    amount: row.amount,
    counterpartyName: row.counterpartyName,
    currencyCode: row.currencyCode,
    description: row.description,
    entryKind: row.kind,
    kind: 'staged_row',
    occurredOn: row.occurredOn,
    rowNumber: row.rowNumber,
  };
}

function push<Value>(
  map: Map<string, Value[]>,
  key: string,
  value: Value,
): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

export type DetectImportDuplicatesOptions = Readonly<{
  /**
   * Whether a row will be recorded by the confirmation, given the evidence
   * just found for it. Only such rows can be the file-row candidate of a
   * later row: an excluded row, or one kept as the existing entry, never
   * stands for "the existing record". Defaults to every row.
   */
  recordable?: (
    rowNumber: number,
    evidence: ImportDuplicateEvidence | null,
  ) => boolean;
}>;

/**
 * Applies rule v1 to the rows of one batch against the entries of its
 * account (the caller reads them for that owner and account only). Returns
 * the evidence by row number; rows without a candidate are absent. A row is
 * only compared with earlier recordable rows of the file, so the first
 * occurrence is never flagged by a later one.
 */
export function detectImportDuplicates(
  rows: readonly DuplicateProbeRow[],
  transactions: readonly DuplicateTransactionRecord[],
  currencyCode: string,
  options: DetectImportDuplicatesOptions = {},
): ReadonlyMap<number, ImportDuplicateEvidence> {
  const recordable = options.recordable ?? ((): boolean => true);
  const byExternalId = new Map<string, DuplicateTransactionRecord[]>();
  const bySuspectKey = new Map<string, DuplicateTransactionRecord[]>();
  const sortedTransactions = [...transactions].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  for (const record of sortedTransactions) {
    if (record.externalId !== null) {
      push(byExternalId, record.externalId, record);
    }
    const key = suspectKey(record);
    if (key !== null) push(bySuspectKey, key, record);
  }

  type ComparableRow = Comparable & Readonly<{ rowNumber: number }>;
  const rowsByExternalId = new Map<string, ComparableRow>();
  const rowsBySuspectKey = new Map<string, ComparableRow[]>();
  const evidence = new Map<number, ImportDuplicateEvidence>();
  const sortedRows = [...rows].sort((a, b) => a.rowNumber - b.rowNumber);
  for (const probe of sortedRows) {
    const row: ComparableRow = { ...probe, currencyCode };
    const key = suspectKey(row);
    const found = findCandidate(row, key);
    const rowEvidence: ImportDuplicateEvidence | null =
      found === null
        ? null
        : {
            candidate:
              found.source === 'transaction'
                ? transactionCandidate(found.record)
                : rowCandidate(found.record),
            matchedFields: matchedFields(row, found.record),
            ruleVersion: IMPORT_DUPLICATE_RULE_VERSION,
            status: found.status,
          };
    if (rowEvidence !== null) evidence.set(row.rowNumber, rowEvidence);
    if (!recordable(row.rowNumber, rowEvidence)) continue;
    if (row.externalId !== null && !rowsByExternalId.has(row.externalId)) {
      rowsByExternalId.set(row.externalId, row);
    }
    if (key !== null) push(rowsBySuspectKey, key, row);
  }
  return evidence;

  function findCandidate(
    row: ComparableRow,
    key: string | null,
  ):
    | Readonly<{
        source: 'transaction';
        status: ImportDuplicateStatus;
        record: DuplicateTransactionRecord;
      }>
    | Readonly<{
        source: 'staged_row';
        status: ImportDuplicateStatus;
        record: ComparableRow;
      }>
    | null {
    if (row.externalId !== null) {
      const recorded = byExternalId.get(row.externalId)?.[0];
      if (recorded !== undefined) {
        return { record: recorded, source: 'transaction', status: 'exact' };
      }
      const earlier = rowsByExternalId.get(row.externalId);
      if (earlier !== undefined) {
        return { record: earlier, source: 'staged_row', status: 'exact' };
      }
    }
    if (key === null) return null;
    const recorded = bySuspectKey
      .get(key)
      ?.find((record) => counterpartiesCompatible(row, record));
    if (recorded !== undefined) {
      return { record: recorded, source: 'transaction', status: 'suspected' };
    }
    const earlier = rowsBySuspectKey
      .get(key)
      ?.find((other) => counterpartiesCompatible(row, other));
    return earlier === undefined
      ? null
      : { record: earlier, source: 'staged_row', status: 'suspected' };
  }
}

/** A stable text form of the evidence, used to compare two detections. */
export function importDuplicateEvidenceKey(
  evidence: ImportDuplicateEvidence,
): string {
  const { candidate } = evidence;
  return JSON.stringify([
    evidence.ruleVersion,
    evidence.status,
    [...evidence.matchedFields],
    candidate.kind,
    candidate.kind === 'transaction' ? candidate.id : candidate.rowNumber,
    candidate.kind === 'transaction' ? candidate.version : null,
    candidate.kind === 'transaction' ? candidate.updatedAt : null,
    candidate.occurredOn,
    candidate.entryKind,
    candidate.amount,
    candidate.currencyCode,
    candidate.description,
    candidate.counterpartyName,
  ]);
}

/**
 * Keeps the previous decision only when the new detection found exactly the
 * same evidence; any change (another candidate, a changed candidate, a new
 * rule version) asks the holder to decide again (INV-031).
 */
export function reconcileImportDuplicate(
  previous: StagedRowDuplicate | null,
  evidence: ImportDuplicateEvidence | null,
): StagedRowDuplicate | null {
  if (evidence === null) return null;
  if (
    previous !== null &&
    importDuplicateEvidenceKey(previous.evidence) ===
      importDuplicateEvidenceKey(evidence)
  ) {
    return previous;
  }
  return {
    decidedAt: null,
    decidedBy: null,
    decision: null,
    evidence,
    reason: null,
  };
}

export function isImportDuplicateDecision(
  value: unknown,
): value is ImportDuplicateDecision {
  return importDuplicateDecisions.some((decision) => decision === value);
}

/** Records the holder's explicit decision; revisable until confirmation. */
export function decideImportDuplicate(
  duplicate: StagedRowDuplicate,
  input: Readonly<{
    decision: ImportDuplicateDecision;
    decidedBy: string;
    decidedAt: Date;
    reason?: string | null | undefined;
  }>,
): StagedRowDuplicate {
  if (!isImportDuplicateDecision(input.decision)) {
    throw new InvalidImportDuplicateError('Unknown duplicate decision.');
  }
  if (input.decidedBy.trim().length === 0) {
    throw new InvalidImportDuplicateError('A decision needs its author.');
  }
  if (Number.isNaN(input.decidedAt.getTime())) {
    throw new InvalidImportDuplicateError('Invalid decision instant.');
  }
  const reason = singleLine(input.reason);
  if (
    reason !== null &&
    Array.from(reason).length > IMPORT_DUPLICATE_REASON_MAX_LENGTH
  ) {
    throw new InvalidImportDuplicateError('Decision reason is too long.');
  }
  return {
    decidedAt: input.decidedAt,
    decidedBy: input.decidedBy,
    decision: input.decision,
    evidence: duplicate.evidence,
    reason,
  };
}

/** Whether a confirmation records the row: not when the holder kept the existing one. */
export function importsStagedRow(
  duplicate: StagedRowDuplicate | null | undefined,
): boolean {
  return duplicate?.decision !== 'keep_existing';
}

export function isUndecidedImportDuplicate(
  duplicate: StagedRowDuplicate | null | undefined,
): boolean {
  return duplicate?.decision === null;
}

/** Restores stored evidence; throws when it is not rule evidence. */
export function parseImportDuplicateEvidence(
  value: unknown,
): ImportDuplicateEvidence {
  const object = record(value);
  const candidate = record(object.candidate);
  const ruleVersion = object.ruleVersion;
  const status = object.status;
  if (
    typeof ruleVersion !== 'number' ||
    !Number.isSafeInteger(ruleVersion) ||
    ruleVersion < 1
  ) {
    throw new InvalidImportDuplicateError('Invalid duplicate rule version.');
  }
  if (!importDuplicateStatuses.some((known) => known === status)) {
    throw new InvalidImportDuplicateError('Invalid duplicate status.');
  }
  const fields = object.matchedFields;
  if (
    !Array.isArray(fields) ||
    !fields.every((field) =>
      importDuplicateMatchFields.some((known) => known === field),
    )
  ) {
    throw new InvalidImportDuplicateError('Invalid matched fields.');
  }
  const values: CandidateValues = {
    amount: nullableText(candidate.amount),
    counterpartyName: nullableText(candidate.counterpartyName),
    currencyCode: text(candidate.currencyCode),
    description: nullableText(candidate.description),
    entryKind:
      candidate.entryKind === 'income' || candidate.entryKind === 'expense'
        ? candidate.entryKind
        : candidate.entryKind === null
          ? null
          : invalid('Invalid candidate kind.'),
    occurredOn: nullableText(candidate.occurredOn),
  };
  let parsed: ImportDuplicateCandidate;
  if (candidate.kind === 'transaction') {
    const version = candidate.version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version)) {
      throw new InvalidImportDuplicateError('Invalid candidate version.');
    }
    parsed = {
      ...values,
      id: text(candidate.id),
      kind: 'transaction',
      updatedAt: text(candidate.updatedAt),
      version,
    };
  } else if (candidate.kind === 'staged_row') {
    const rowNumber = candidate.rowNumber;
    if (typeof rowNumber !== 'number' || !Number.isSafeInteger(rowNumber)) {
      throw new InvalidImportDuplicateError('Invalid candidate row.');
    }
    parsed = { ...values, kind: 'staged_row', rowNumber };
  } else {
    throw new InvalidImportDuplicateError('Unknown candidate kind.');
  }
  return {
    candidate: parsed,
    matchedFields: fields as ImportDuplicateMatchField[],
    ruleVersion,
    status: status as ImportDuplicateStatus,
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidImportDuplicateError('Invalid duplicate evidence.');
  }
  return value as Readonly<Record<string, unknown>>;
}

function text(value: unknown): string {
  if (typeof value !== 'string') return invalid('Invalid evidence text.');
  return value;
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function invalid(message: string): never {
  throw new InvalidImportDuplicateError(message);
}

/** Control characters, line separators and whitespace runs. */
const controlRun = /[\s\p{Cc}\u2028\u2029]+/gu;

function singleLine(value: string | null | undefined): string | null {
  const textValue = value?.replace(controlRun, ' ').trim() ?? '';
  return textValue.length === 0 ? null : textValue;
}

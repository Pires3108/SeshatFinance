import {
  CivilDate,
  decideImportDuplicate,
  editStagedRow,
  FinancialAuditEvent,
  importsStagedRow,
  isStagedRowValid,
  isUndecidedImportDuplicate,
  startOfCivilDay,
  type ImportBatch,
  type ImportBatchTotals,
  type ImportDuplicateDecision,
  type StagedRowEdit,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import { recordNewTransaction } from '../transactions/create-transaction.js';
import {
  summarizeImportBatch,
  type ImportBatchSummary,
} from './import-batch-summary.js';
import {
  ImportDuplicatesChangedError,
  ImportRowNotDuplicateError,
  reviseImportDuplicates,
  withImportDuplicates,
} from './import-duplicates.js';
import type {
  ImportAccountDirectory,
  ImportBatchRepository,
  ImportDuplicateRevision,
  ImportedTransaction,
  StagedRowRecord,
} from './import-ports.js';
import {
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  parseImportBatchResponse,
  serializeImportBatchResponse,
} from './manage-import-batch.js';

export const CONFIRM_IMPORT_BATCH_OPERATION = 'import-batch.confirm';

/** The batch is no longer in preview (confirmed, discarded or failed). */
export class ImportBatchNotStagedError extends Error {
  public constructor() {
    super('The import batch is not awaiting review.');
    this.name = 'ImportBatchNotStagedError';
  }
}

export class ImportStagedRowNotFoundError extends Error {
  public constructor() {
    super('Staged row was not found in the owned import batch.');
    this.name = 'ImportStagedRowNotFoundError';
  }
}

/**
 * Why a row blocks the confirmation. US-075 adds `undecided_duplicate`
 * through an extra check, without changing the confirmation itself.
 */
export type ImportRowConfirmationBlock = 'invalid_row' | 'undecided_duplicate';

/** Returns why an included row blocks the confirmation, or null. */
export type ImportRowConfirmationCheck = (
  row: StagedRowRecord,
) => ImportRowConfirmationBlock | null;

/** A row is recorded only when valid and complete. */
export const invalidRowConfirmationCheck: ImportRowConfirmationCheck = (row) =>
  isStagedRowValid(row) &&
  row.occurredOn !== null &&
  row.amount !== null &&
  row.kind !== null
    ? null
    : 'invalid_row';

/** A duplicate suspicion needs the holder's decision (US-075, RN-039). */
export const undecidedDuplicateConfirmationCheck: ImportRowConfirmationCheck = (
  row,
) => (isUndecidedImportDuplicate(row.duplicate) ? 'undecided_duplicate' : null);

export type ImportConfirmationRefusal =
  | 'invalid_rows'
  | 'undecided_duplicates'
  | 'duplicates_changed'
  | 'nothing_to_confirm'
  | 'account_unavailable';

export class ImportConfirmationRefusedError extends Error {
  public constructor(
    public readonly reason: ImportConfirmationRefusal,
    /** Row numbers that block the confirmation (first 100). */
    public readonly rowNumbers: readonly number[] = [],
  ) {
    super('The import batch cannot be confirmed.');
    this.name = 'ImportConfirmationRefusedError';
  }
}

/** A reviewed row with the batch and summary after the change. */
export type ImportRowReview = Readonly<{
  batch: ImportBatch;
  row: StagedRowRecord;
  summary: ImportBatchSummary;
}>;

type ReviewRepository = Pick<
  ImportBatchRepository,
  | 'findByIdForOwner'
  | 'findRowForOwner'
  | 'saveReviewedRow'
  | 'summarizeRowsForOwner'
>;

type EditRepository = ReviewRepository &
  Pick<
    ImportBatchRepository,
    'listAllRowsForOwner' | 'findDuplicateCandidates'
  >;

type ReviewTarget = Readonly<{
  actorId: string;
  batchId: string;
  rowId: string;
  /** Batch version the client reviewed (optimistic concurrency). */
  version: number;
}>;

async function loadReviewTarget(
  batches: ReviewRepository,
  target: ReviewTarget,
): Promise<Readonly<{ batch: ImportBatch; row: StagedRowRecord }>> {
  const batch = await batches.findByIdForOwner(target.batchId, target.actorId);
  if (batch === null) throw new ImportBatchNotFoundError();
  const row = await batches.findRowForOwner(
    batch.id,
    target.rowId,
    target.actorId,
  );
  if (row === null) throw new ImportStagedRowNotFoundError();
  if (batch.status !== 'preview') throw new ImportBatchNotStagedError();
  if (batch.version !== target.version) throw new ImportBatchConflictError();
  return { batch, row };
}

async function saveReview(
  batches: ReviewRepository,
  batch: ImportBatch,
  expectedVersion: number,
  row: StagedRowRecord,
  actorId: string,
  duplicates: readonly ImportDuplicateRevision[] = [],
): Promise<ImportRowReview> {
  if (
    !(await batches.saveReviewedRow(batch, expectedVersion, row, duplicates))
  ) {
    throw new ImportBatchConflictError();
  }
  const counts = await batches.summarizeRowsForOwner(batch.id, actorId);
  return { batch, row, summary: summarizeImportBatch(batch, counts) };
}

/**
 * Saves one reviewed row after running the duplicate rule again over the
 * whole batch (US-075): an edit, an exclusion or a decision can change
 * which rows will be recorded and so which rows match each other. Other
 * rows whose suspicion changed are saved in the same write.
 */
async function saveWithDuplicates(
  batches: EditRepository,
  batch: ImportBatch,
  expectedVersion: number,
  changed: StagedRowRecord,
  actorId: string,
): Promise<ImportRowReview> {
  const all = (await batches.listAllRowsForOwner(batch.id, actorId)).map(
    (stored) => (stored.id === changed.id ? changed : stored),
  );
  const candidates = await batches.findDuplicateCandidates(
    actorId,
    batch.toSnapshot().accountId,
    all,
  );
  const revisions = reviseImportDuplicates(all, candidates, batch.currency);
  const [saved] = withImportDuplicates([changed], revisions);
  return saveReview(
    batches,
    batch,
    expectedVersion,
    saved ?? changed,
    actorId,
    revisions.filter((revision) => revision.rowId !== changed.id),
  );
}

export type EditImportStagedRowCommand = ReviewTarget & StagedRowEdit;

/**
 * Edits one staged row and revalidates it (RF-077), duplicate suspicions
 * included (US-075): the whole batch is compared again, since an edit can
 * create or remove a match with another row. Only the staging and the batch
 * version change: no entry and no balance (INV-030).
 */
export class EditImportStagedRowUseCase {
  public constructor(
    private readonly batches: EditRepository,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: EditImportStagedRowCommand,
  ): Promise<ImportRowReview> {
    const { batch, row } = await loadReviewTarget(this.batches, command);
    const revised = editStagedRow(
      row,
      {
        amount: command.amount,
        counterpartyName: command.counterpartyName,
        description: command.description,
        kind: command.kind,
        occurredOn: command.occurredOn,
      },
      batch.currency,
    );
    const at = this.clock.now();
    const edited: StagedRowRecord = {
      ...revised,
      duplicate: row.duplicate ?? null,
      editedAt: at,
      excluded: row.excluded,
      id: row.id,
    };
    const expectedVersion = batch.version;
    batch.reviseStaging(
      revisedTotals(
        batch.toSnapshot().totals,
        isStagedRowValid(row),
        isStagedRowValid(revised),
      ),
      at,
    );
    return saveWithDuplicates(
      this.batches,
      batch,
      expectedVersion,
      edited,
      command.actorId,
    );
  }
}

export type DecideImportDuplicateCommand = ReviewTarget &
  Readonly<{ decision: ImportDuplicateDecision; reason?: string | null }>;

/**
 * Records the holder's decision on a duplicate suspicion (US-075, RN-039):
 * keep the existing entry (the row is not recorded, but stays in the
 * staging), import the new one or keep both. Revisable until confirmation;
 * repeating the current decision writes nothing. The compared entry is
 * never changed or deleted.
 */
export class DecideImportDuplicateUseCase {
  public constructor(
    private readonly batches: EditRepository,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: DecideImportDuplicateCommand,
  ): Promise<ImportRowReview> {
    const { batch, row } = await loadReviewTarget(this.batches, command);
    const duplicate = row.duplicate ?? null;
    if (duplicate === null) throw new ImportRowNotDuplicateError();
    const at = this.clock.now();
    const decided = decideImportDuplicate(duplicate, {
      decidedAt: at,
      decidedBy: command.actorId,
      decision: command.decision,
      reason: command.reason,
    });
    if (
      decided.decision === duplicate.decision &&
      decided.reason === duplicate.reason
    ) {
      const counts = await this.batches.summarizeRowsForOwner(
        batch.id,
        command.actorId,
      );
      return { batch, row, summary: summarizeImportBatch(batch, counts) };
    }
    const expectedVersion = batch.version;
    batch.reviseStaging(batch.toSnapshot().totals, at);
    return saveWithDuplicates(
      this.batches,
      batch,
      expectedVersion,
      { ...row, duplicate: decided },
      command.actorId,
    );
  }
}

/**
 * Excludes a row from the confirmation, or includes it again, and runs the
 * duplicate rule again (an excluded row is never "the existing record" of
 * another row). Repeating the current state writes nothing.
 */
export class SetImportStagedRowExclusionUseCase {
  public constructor(
    private readonly batches: EditRepository,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: ReviewTarget & Readonly<{ excluded: boolean }>,
  ): Promise<ImportRowReview> {
    const { batch, row } = await loadReviewTarget(this.batches, command);
    if (row.excluded === command.excluded) {
      const counts = await this.batches.summarizeRowsForOwner(
        batch.id,
        command.actorId,
      );
      return { batch, row, summary: summarizeImportBatch(batch, counts) };
    }
    const expectedVersion = batch.version;
    batch.reviseStaging(batch.toSnapshot().totals, this.clock.now());
    return saveWithDuplicates(
      this.batches,
      batch,
      expectedVersion,
      { ...row, excluded: command.excluded },
      command.actorId,
    );
  }
}

/** Zone used to turn a civil date into the entry instant. */
export interface ImportOwnerCalendar {
  timeZoneOf(ownerId: string): Promise<string>;
}

export type ConfirmImportBatchCommand = Readonly<{
  actorId: string;
  batchId: string;
  /** Batch version the client reviewed; part of the idempotent payload. */
  version: number;
  idempotencyKey: string;
}>;

export type ImportConfirmationResult = Readonly<{
  batch: ImportBatch;
  /** Entries recorded by the confirmation. */
  importedCount: number;
  /** Included rows not recorded because the holder kept the existing one. */
  skippedCount: number;
}>;

/**
 * Records the included valid rows as entries of the target account, all or
 * nothing (US-074, ADR-051). The key is bound to the batch id and version
 * (ADR-035): a retry returns the original result; any other confirmation of
 * a confirmed batch is refused without writing.
 */
export class ConfirmImportBatchUseCase {
  public constructor(
    private readonly batches: Pick<
      ImportBatchRepository,
      | 'findIdempotentResponse'
      | 'findByIdForOwner'
      | 'listAllRowsForOwner'
      | 'confirmImportAtomically'
      | 'saveDuplicateRevisions'
    >,
    private readonly accounts: ImportAccountDirectory,
    private readonly calendar: ImportOwnerCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly checks: readonly ImportRowConfirmationCheck[] = [
      invalidRowConfirmationCheck,
      undecidedDuplicateConfirmationCheck,
    ],
  ) {}

  public async execute(
    command: ConfirmImportBatchCommand,
  ): Promise<ImportConfirmationResult> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: CONFIRM_IMPORT_BATCH_OPERATION,
      ownerId: command.actorId,
      payload: {
        batchId: command.batchId.toLowerCase(),
        version: command.version,
      },
      requestedAt: at,
    };
    const replayed = await this.batches.findIdempotentResponse(request);
    if (replayed !== null) return parseImportConfirmationResponse(replayed);

    const batch = await this.batches.findByIdForOwner(
      command.batchId,
      command.actorId,
    );
    if (batch === null) throw new ImportBatchNotFoundError();
    if (batch.status === 'confirmed') {
      // A retry with the same key can read the batch just after the original
      // request committed: answer with the stored result, not a refusal.
      const committed = await this.batches.findIdempotentResponse(request);
      if (committed !== null) return parseImportConfirmationResponse(committed);
    }
    if (batch.status !== 'preview') throw new ImportBatchNotStagedError();
    if (batch.version !== command.version) throw new ImportBatchConflictError();

    const rows = await this.batches.listAllRowsForOwner(
      batch.id,
      command.actorId,
    );
    const included = rows.filter((row) => !row.excluded);
    this.assertConfirmable(included);
    const recorded = included.filter((row) => importsStagedRow(row.duplicate));
    if (recorded.length === 0) {
      throw new ImportConfirmationRefusedError('nothing_to_confirm');
    }

    const snapshot = batch.toSnapshot();
    const currency = await this.accounts.activeAccountCurrency(
      command.actorId,
      snapshot.accountId,
    );
    if (currency?.equals(batch.currency) !== true) {
      throw new ImportConfirmationRefusedError('account_unavailable');
    }
    const timeZone = await this.calendar.timeZoneOf(command.actorId);
    const transactions: ImportedTransaction[] = [];
    const auditEvents: FinancialAuditEvent[] = [];
    for (const row of recorded) {
      const { transaction, auditEvent } = recordNewTransaction(
        {
          accountId: snapshot.accountId,
          actorId: command.actorId,
          amount: required(row.amount),
          counterpartyName: row.counterpartyName,
          currency,
          description: row.description,
          kind: required(row.kind),
          occurredAt: startOfCivilDay(
            CivilDate.parse(required(row.occurredOn)),
            timeZone,
          ),
        },
        at,
        this.identifiers,
      );
      transactions.push({ externalId: row.externalId, transaction });
      auditEvents.push(auditEvent);
    }
    const expectedVersion = batch.version;
    batch.confirm(at);
    auditEvents.push(
      FinancialAuditEvent.create({
        action: 'updated',
        actorId: command.actorId,
        id: this.identifiers.generate(),
        occurredAt: at,
        ownerId: command.actorId,
        resourceId: batch.id,
        resourceType: 'import-batch',
      }),
    );
    const includedIds = new Set(included.map((row) => row.id));
    const batchCurrency = batch.currency;
    let stored: string;
    try {
      stored = await this.batches.confirmImportAtomically(
        request,
        {
          auditEvents,
          batch,
          duplicateRevalidation: {
            accountId: snapshot.accountId,
            probes: rows,
            revise: (candidates) =>
              reviseImportDuplicates(rows, candidates, batchCurrency).filter(
                (revision) => includedIds.has(revision.rowId),
              ),
          },
          expectedVersion,
          transactions,
        },
        () =>
          serializeImportConfirmationResponse({
            batch,
            importedCount: transactions.length,
            skippedCount: included.length - recorded.length,
          }),
      );
    } catch (error) {
      if (!(error instanceof ImportDuplicatesChangedError)) throw error;
      try {
        await this.markForReview(command, expectedVersion, error.revisions);
      } catch {
        // A concurrent change won; the refusal below still stands and the
        // holder reloads the batch either way.
      }
      throw new ImportConfirmationRefusedError(
        'duplicates_changed',
        error.revisions.slice(0, 100).map((revision) => revision.rowNumber),
      );
    }
    return parseImportConfirmationResponse(stored);
  }

  /**
   * Saves the new evidence (decisions reset) after the refused confirmation
   * rolled back, so the holder reviews the changed rows (US-075, INV-031).
   * A concurrent change wins; the holder reloads either way.
   */
  private async markForReview(
    command: ConfirmImportBatchCommand,
    expectedVersion: number,
    revisions: readonly ImportDuplicateRevision[],
  ): Promise<void> {
    const current = await this.batches.findByIdForOwner(
      command.batchId,
      command.actorId,
    );
    if (current?.status !== 'preview' || current.version !== expectedVersion) {
      return;
    }
    current.reviseStaging(current.toSnapshot().totals, this.clock.now());
    await this.batches.saveDuplicateRevisions(
      current,
      expectedVersion,
      revisions,
    );
  }

  private assertConfirmable(included: readonly StagedRowRecord[]): void {
    const blocked = new Map<ImportRowConfirmationBlock, number[]>();
    for (const row of included) {
      for (const check of this.checks) {
        const block = check(row);
        if (block === null) continue;
        const list = blocked.get(block) ?? [];
        if (list.length < 100) list.push(row.rowNumber);
        blocked.set(block, list);
      }
    }
    const invalid = blocked.get('invalid_row');
    if (invalid !== undefined) {
      throw new ImportConfirmationRefusedError('invalid_rows', invalid);
    }
    const duplicates = blocked.get('undecided_duplicate');
    if (duplicates !== undefined) {
      throw new ImportConfirmationRefusedError(
        'undecided_duplicates',
        duplicates,
      );
    }
    if (included.length === 0) {
      throw new ImportConfirmationRefusedError('nothing_to_confirm');
    }
  }
}

function required<Value>(value: Value | null): Value {
  if (value === null) throw new ImportConfirmationRefusedError('invalid_rows');
  return value;
}

function revisedTotals(
  totals: ImportBatchTotals,
  wasValid: boolean,
  isValid: boolean,
): ImportBatchTotals {
  if (wasValid === isValid) return totals;
  const shift = isValid ? 1 : -1;
  return {
    invalid: totals.invalid - shift,
    rows: totals.rows,
    valid: totals.valid + shift,
  };
}

export function serializeImportConfirmationResponse(
  result: ImportConfirmationResult,
): string {
  return JSON.stringify({
    batch: JSON.parse(serializeImportBatchResponse(result.batch)) as unknown,
    importedCount: result.importedCount,
    skippedCount: result.skippedCount,
  });
}

export function parseImportConfirmationResponse(
  response: string,
): ImportConfirmationResult {
  const raw = JSON.parse(response) as {
    batch: unknown;
    importedCount: number;
    skippedCount?: number;
  };
  return {
    batch: parseImportBatchResponse(JSON.stringify(raw.batch)),
    importedCount: raw.importedCount,
    skippedCount: raw.skippedCount ?? 0,
  };
}

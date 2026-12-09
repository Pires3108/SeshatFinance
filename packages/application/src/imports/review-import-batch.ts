import {
  CivilDate,
  editStagedRow,
  FinancialAuditEvent,
  isStagedRowValid,
  startOfCivilDay,
  type ImportBatch,
  type ImportBatchTotals,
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
import type {
  ImportAccountDirectory,
  ImportBatchRepository,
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

export type ImportConfirmationRefusal =
  | 'invalid_rows'
  | 'undecided_duplicates'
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
): Promise<ImportRowReview> {
  if (!(await batches.saveReviewedRow(batch, expectedVersion, row))) {
    throw new ImportBatchConflictError();
  }
  const counts = await batches.summarizeRowsForOwner(batch.id, actorId);
  return { batch, row, summary: summarizeImportBatch(batch, counts) };
}

export type EditImportStagedRowCommand = ReviewTarget & StagedRowEdit;

/**
 * Edits one staged row and revalidates it (RF-077). Only the staging and
 * the batch version change: no entry and no balance (INV-030).
 */
export class EditImportStagedRowUseCase {
  public constructor(
    private readonly batches: ReviewRepository,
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
    const expectedVersion = batch.version;
    batch.reviseStaging(
      revisedTotals(
        batch.toSnapshot().totals,
        isStagedRowValid(row),
        isStagedRowValid(revised),
      ),
      at,
    );
    return saveReview(
      this.batches,
      batch,
      expectedVersion,
      { ...revised, editedAt: at, excluded: row.excluded, id: row.id },
      command.actorId,
    );
  }
}

/**
 * Excludes a row from the confirmation, or includes it again. Repeating
 * the current state writes nothing.
 */
export class SetImportStagedRowExclusionUseCase {
  public constructor(
    private readonly batches: ReviewRepository,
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
    return saveReview(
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
    >,
    private readonly accounts: ImportAccountDirectory,
    private readonly calendar: ImportOwnerCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly checks: readonly ImportRowConfirmationCheck[] = [
      invalidRowConfirmationCheck,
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
    if (batch.status !== 'preview') throw new ImportBatchNotStagedError();
    if (batch.version !== command.version) throw new ImportBatchConflictError();

    const rows = await this.batches.listAllRowsForOwner(
      batch.id,
      command.actorId,
    );
    const included = rows.filter((row) => !row.excluded);
    this.assertConfirmable(included);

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
    for (const row of included) {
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
    const stored = await this.batches.confirmImportAtomically(
      request,
      { auditEvents, batch, expectedVersion, transactions },
      () =>
        serializeImportConfirmationResponse({
          batch,
          importedCount: transactions.length,
        }),
    );
    return parseImportConfirmationResponse(stored);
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
  });
}

export function parseImportConfirmationResponse(
  response: string,
): ImportConfirmationResult {
  const raw = JSON.parse(response) as {
    batch: unknown;
    importedCount: number;
  };
  return {
    batch: parseImportBatchResponse(JSON.stringify(raw.batch)),
    importedCount: raw.importedCount,
  };
}

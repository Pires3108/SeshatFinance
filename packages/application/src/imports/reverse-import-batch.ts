import { FinancialAuditEvent, type ImportBatch } from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { TransactionDependency } from '../transactions/transaction-dependencies.js';
import type { ImportBatchRepository } from './import-ports.js';
import {
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  parseImportBatchResponse,
  serializeImportBatchResponse,
} from './manage-import-batch.js';

export const REVERSE_IMPORT_BATCH_OPERATION = 'import-batch.reverse';
/** Dependencies listed by the impact query; the total is always exact. */
export const IMPORT_REVERSAL_DEPENDENCY_LIMIT = 100;

/** Only a confirmed batch can be reversed, and only once. */
export class ImportBatchNotReversibleError extends Error {
  public constructor() {
    super('Only a confirmed import batch can be reversed.');
    this.name = 'ImportBatchNotReversibleError';
  }
}

/** A later financial link rests on the batch; nothing was written (INV-034). */
export class ImportReversalBlockedError extends Error {
  public constructor(
    public readonly dependencies: readonly TransactionDependency[],
  ) {
    super('Later financial links prevent the import reversal.');
    this.name = 'ImportReversalBlockedError';
  }
}

/**
 * The count typed by the owner is not the number of entries the reversal
 * would withdraw; nothing was written and the key stays free (ADR-055).
 */
export class ImportReversalConfirmationError extends Error {
  public constructor() {
    super('The confirmed count does not match the entries to reverse.');
    this.name = 'ImportReversalConfirmationError';
  }
}

export type ImportedEntryState =
  'active' | 'archived' | 'trashed' | 'eliminated';

/** An entry recorded by the batch, as shown to its owner. */
export type ImportedEntry = Readonly<{
  id: string;
  description: string | null;
  /** Civil date in the entry's own time zone. */
  occurredOn: string;
  state: ImportedEntryState;
  /** A revision changed its amount, kind, instant or description. */
  edited: boolean;
}>;

export type ImportReversalInspection = Readonly<{
  entries: readonly ImportedEntry[];
  dependencies: readonly TransactionDependency[];
}>;

type ReversalCounts = Readonly<{
  reversedCount: number;
  alreadyEliminatedCount: number;
}>;

export type ImportReversalWrite = Readonly<{
  /** Already reversed; saved only if the stored version still matches. */
  batch: ImportBatch;
  expectedVersion: number;
  /** Entries the owner confirmed to withdraw; checked under the lock. */
  confirmedCount: number;
  /** Events for the entries found under the lock, in order. */
  auditEvents(entryIds: readonly string[]): readonly FinancialAuditEvent[];
}>;

export interface ImportReversalRepository {
  /** Entries and blocking dependencies of a confirmed batch; read only. */
  inspect(batch: ImportBatch): Promise<ImportReversalInspection>;
  /**
   * In one transaction: claims the key, moves the batch from confirmed at
   * the expected version, locks its entries, checks the dependencies again,
   * eliminates every remaining entry and stores the audit and the response.
   * Returns the stored response on a replay. Throws ImportBatchConflictError
   * when the batch changed, ImportReversalBlockedError when a dependency
   * exists and ImportReversalConfirmationError when the confirmed count is
   * not the number of remaining entries; nothing is written then.
   */
  reverseAtomically(
    request: IdempotencyRequest,
    write: ImportReversalWrite,
    serialize: (counts: ReversalCounts) => string,
  ): Promise<string>;
}

/** A blocking dependency with the entry it rests on, when there is one. */
export type ImportReversalDependency = Readonly<{
  kind: TransactionDependency['kind'];
  resourceId: string;
  entry: Omit<ImportedEntry, 'edited' | 'state'> | null;
  dependentEntry: TransactionDependency['dependentEntry'];
}>;

export type ImportReversalImpact = Readonly<{
  batch: ImportBatch;
  /** No blocking dependency right now; the command checks again. */
  reversible: boolean;
  entries: Readonly<
    Record<ImportedEntryState, number> & {
      totalCount: number;
      /** Entries the reversal withdraws: all but the eliminated ones. */
      toReverse: number;
      /** Entries to withdraw that were edited after the import. */
      editedCount: number;
    }
  >;
  dependencies: Readonly<{
    totalCount: number;
    /** The first IMPORT_REVERSAL_DEPENDENCY_LIMIT. */
    items: readonly ImportReversalDependency[];
  }>;
}>;

/** What a reversal would withdraw and what prevents it (RF-080). */
export class GetImportReversalImpactUseCase {
  public constructor(
    private readonly batches: Pick<ImportBatchRepository, 'findByIdForOwner'>,
    private readonly reversals: Pick<ImportReversalRepository, 'inspect'>,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; batchId: string }>,
  ): Promise<ImportReversalImpact> {
    const batch = await this.batches.findByIdForOwner(
      query.batchId,
      query.actorId,
    );
    if (batch === null) throw new ImportBatchNotFoundError();
    if (batch.status !== 'confirmed') throw new ImportBatchNotReversibleError();
    const { dependencies, entries } = await this.reversals.inspect(batch);
    const count = (state: ImportedEntryState): number =>
      entries.filter((entry) => entry.state === state).length;
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const eliminated = count('eliminated');
    return {
      batch,
      dependencies: {
        items: dependencies
          .slice(0, IMPORT_REVERSAL_DEPENDENCY_LIMIT)
          .map(({ dependentEntry, kind, resourceId, transactionId }) => {
            const entry =
              transactionId === null ? undefined : byId.get(transactionId);
            return {
              dependentEntry,
              entry:
                entry === undefined
                  ? null
                  : {
                      description: entry.description,
                      id: entry.id,
                      occurredOn: entry.occurredOn,
                    },
              kind,
              resourceId,
            };
          }),
        totalCount: dependencies.length,
      },
      entries: {
        active: count('active'),
        archived: count('archived'),
        editedCount: entries.filter(
          (entry) => entry.edited && entry.state !== 'eliminated',
        ).length,
        eliminated,
        toReverse: entries.length - eliminated,
        totalCount: entries.length,
        trashed: count('trashed'),
      },
      reversible: dependencies.length === 0,
    };
  }
}

export type ReverseImportBatchCommand = Readonly<{
  actorId: string;
  batchId: string;
  /** Batch version the client saw in the impact query. */
  version: number;
  /** Number of entries to withdraw, typed by the owner to confirm. */
  confirmedCount: number;
  idempotencyKey: string;
}>;

export type ImportReversalResult = Readonly<{ batch: ImportBatch }> &
  ReversalCounts;

/**
 * Withdraws every entry of a confirmed batch, or none (US-080, RN-041,
 * INV-033, ADR-055). A retry with the same key returns the original result
 * (ADR-035). It only reorganizes records: nothing is undone outside Seshat.
 */
export class ReverseImportBatchUseCase {
  public constructor(
    private readonly batches: Pick<
      ImportBatchRepository,
      'findByIdForOwner' | 'findIdempotentResponse'
    >,
    private readonly reversals: Pick<
      ImportReversalRepository,
      'reverseAtomically'
    >,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ReverseImportBatchCommand,
  ): Promise<ImportReversalResult> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: REVERSE_IMPORT_BATCH_OPERATION,
      ownerId: command.actorId,
      payload: {
        batchId: command.batchId.toLowerCase(),
        confirmedCount: command.confirmedCount,
        version: command.version,
      },
      requestedAt: at,
    };
    const replayed = await this.batches.findIdempotentResponse(request);
    if (replayed !== null) return parseImportReversalResponse(replayed);

    const batch = await this.batches.findByIdForOwner(
      command.batchId,
      command.actorId,
    );
    if (batch === null) throw new ImportBatchNotFoundError();
    if (batch.status === 'reversed') {
      // The original request may have committed between the two reads.
      const committed = await this.batches.findIdempotentResponse(request);
      if (committed !== null) return parseImportReversalResponse(committed);
    }
    if (batch.status !== 'confirmed') throw new ImportBatchNotReversibleError();
    if (batch.version !== command.version) throw new ImportBatchConflictError();

    const expectedVersion = batch.version;
    batch.reverse(at);
    const event = (
      action: 'eliminated' | 'updated',
      resourceType: 'transaction' | 'import-batch',
      resourceId: string,
    ): FinancialAuditEvent =>
      FinancialAuditEvent.create({
        action,
        actorId: command.actorId,
        id: this.identifiers.generate(),
        occurredAt: at,
        ownerId: command.actorId,
        resourceId,
        resourceType,
      });
    const stored = await this.reversals.reverseAtomically(
      request,
      {
        auditEvents: (entryIds) => [
          ...entryIds.map((id) => event('eliminated', 'transaction', id)),
          event('updated', 'import-batch', batch.id),
        ],
        batch,
        confirmedCount: command.confirmedCount,
        expectedVersion,
      },
      (counts) => serializeImportReversalResponse({ batch, ...counts }),
    );
    return parseImportReversalResponse(stored);
  }
}

export function serializeImportReversalResponse(
  result: ImportReversalResult,
): string {
  return JSON.stringify({
    alreadyEliminatedCount: result.alreadyEliminatedCount,
    batch: JSON.parse(serializeImportBatchResponse(result.batch)) as unknown,
    reversedCount: result.reversedCount,
  });
}

export function parseImportReversalResponse(
  response: string,
): ImportReversalResult {
  const raw = JSON.parse(response) as {
    batch: unknown;
    reversedCount: number;
    alreadyEliminatedCount: number;
  };
  return {
    alreadyEliminatedCount: raw.alreadyEliminatedCount,
    batch: parseImportBatchResponse(JSON.stringify(raw.batch)),
    reversedCount: raw.reversedCount,
  };
}

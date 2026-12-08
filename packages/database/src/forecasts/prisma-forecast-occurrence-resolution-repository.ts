import {
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceNotFoundError,
  ForecastOccurrenceNotRecurrenceError,
  ForecastRealizationVersionConflictError,
  InvalidForecastRealizationReferenceError,
  type ForecastDecisionWrite,
  type ForecastOccurrenceDecision,
  type ForecastOccurrenceDecisionRepository,
  type ForecastOccurrenceResolutionRepository,
  type ForecastRealizationWrite,
  type ForecastReopenWrite,
  type ForecastUndoWrite,
  type IdempotencyRequest,
  type RescheduledOccurrenceRef,
} from '@seshat/application';
import {
  decodeOccurrenceId,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  ForecastOccurrenceResolution,
  eventResolutionKey,
  recurrenceResolutionKey,
  InvalidOccurrenceResolutionError,
  CivilDate,
  rescheduledProjected,
  resolveEventOccurrence,
  resolveOccurrence,
  snapshotOfProjected,
  Transaction,
  type FinancialAuditEvent,
  type ForecastWindow,
  type OccurrenceIdParts,
  type OccurrenceResolutionState,
  type ProjectedOccurrence,
  type ProjectedOccurrenceSnapshot,
  type ResolvedOccurrenceIds,
} from '@seshat/domain';

import { insertFinancialAuditEvent } from '../audit/index.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';
import { PrismaTransactionRunner } from '../prisma/prisma-transaction-runner.js';
import {
  forecastWriteGuard,
  isUniqueViolation,
} from './forecast-write-errors.js';
import { lockForecastEvent } from './prisma-forecast-event-repository.js';
import { lockRecurrenceRule } from './prisma-recurrence-rule-repository.js';

type TransactionClient = Prisma.TransactionClient;
type PersistedResolution =
  Prisma.ForecastOccurrenceResolutionGetPayload<object>;
type PersistedTransaction = Prisma.TransactionGetPayload<object>;

/**
 * Resolutions of projected occurrences (US-062, US-063, ADR-045). A
 * confirmation writes the declared transaction, the resolution and the
 * audit in one transaction; a discard or a reschedule writes the resolution
 * and the audit only (no transaction, INV-020). Every write is serialized
 * by a lock on the rule or the event, and partial unique indexes keep at
 * most one active resolution per occurrence.
 */
export class PrismaForecastOccurrenceResolutionRepository
  implements
    ForecastOccurrenceResolutionRepository,
    ForecastOccurrenceDecisionRepository
{
  private readonly transactions: PrismaTransactionRunner;

  public constructor(
    private readonly client: PrismaClient,
    transactions?: PrismaTransactionRunner,
  ) {
    this.transactions = transactions ?? new PrismaTransactionRunner(client);
  }

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return findActiveIdempotentResponse(this.client, request);
  }

  public async findActiveForOccurrence(
    occurrenceId: string,
    ownerId: string,
  ): Promise<ForecastOccurrenceResolution | null> {
    const row = await this.client.forecastOccurrenceResolution.findFirst({
      where: activeWhere(decodeOccurrenceId(occurrenceId), ownerId),
    });
    return row === null ? null : restore(row);
  }

  public async listActiveOccurrenceIds(
    ownerId: string,
    window: ForecastWindow,
  ): Promise<ResolvedOccurrenceIds> {
    const range = {
      gte: civilDate(window.from.toString()),
      lt: civilDate(window.toExclusive.toString()),
    };
    const [recurrences, events] = await Promise.all([
      this.client.forecastOccurrenceResolution.findMany({
        select: { ruleId: true, scheduledOn: true },
        where: {
          ownerId,
          scheduledOn: range,
          source: 'recurrence',
          undoneAt: null,
        },
      }),
      this.client.forecastOccurrenceResolution.findMany({
        select: { forecastEventId: true },
        where: {
          forecastEvent: { dueOn: range },
          ownerId,
          source: 'event',
          undoneAt: null,
        },
      }),
    ]);
    // Resolution keys (rule + date, or event): a date resolved under one
    // version stays resolved when a later version owns it (INV-021).
    const keys = new Set<string>();
    for (const row of recurrences) {
      if (row.ruleId !== null && row.scheduledOn !== null) {
        keys.add(
          recurrenceResolutionKey(
            row.ruleId,
            CivilDate.parse(isoDate(row.scheduledOn)),
          ),
        );
      }
    }
    for (const row of events) {
      if (row.forecastEventId !== null) {
        keys.add(eventResolutionKey(row.forecastEventId));
      }
    }
    return keys;
  }

  public async listActiveEventRealizations(
    ownerId: string,
  ): Promise<ReadonlyMap<string, string>> {
    const rows = await this.client.forecastOccurrenceResolution.findMany({
      select: { forecastEventId: true, transactionId: true },
      where: {
        ownerId,
        source: 'event',
        state: 'confirmed',
        undoneAt: null,
      },
    });
    const realized = new Map<string, string>();
    for (const row of rows) {
      if (row.forecastEventId !== null && row.transactionId !== null) {
        realized.set(row.forecastEventId, row.transactionId);
      }
    }
    return realized;
  }

  /** Active reschedules by new date (US-063), at most `limit + 1`. */
  public async listActiveReschedules(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly RescheduledOccurrenceRef[]> {
    const rows = await this.client.forecastOccurrenceResolution.findMany({
      orderBy: [{ rescheduledOn: 'asc' }, { id: 'asc' }],
      select: { rescheduledOn: true, ruleId: true, scheduledOn: true },
      take: limit + 1,
      where: {
        ownerId,
        rescheduledOn: {
          gte: civilDate(window.from.toString()),
          lt: civilDate(window.toExclusive.toString()),
        },
        source: 'recurrence',
        state: 'rescheduled',
        undoneAt: null,
      },
    });
    const refs: RescheduledOccurrenceRef[] = [];
    for (const row of rows) {
      if (
        row.ruleId === null ||
        row.scheduledOn === null ||
        row.rescheduledOn === null
      ) {
        continue;
      }
      refs.push({
        rescheduledOn: CivilDate.parse(isoDate(row.rescheduledOn)),
        ruleId: row.ruleId,
        scheduledOn: CivilDate.parse(isoDate(row.scheduledOn)),
      });
    }
    return refs;
  }

  public confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string> {
    return this.resolveAtomically(
      request,
      write.resolution,
      write.supersedes ?? null,
      write.auditEvents,
      response,
      async (client, occurrence) => {
        await lockUsableAccount(client, write.transaction, request.ownerId);
        // The marker of the version read under the lock, not of the form.
        await insertEntry(
          client,
          write.transaction,
          write.timeZone,
          occurrence.subscription === true,
        );
      },
    );
  }

  /** A discard or a reschedule of a recurrence occurrence (US-063). */
  public decideAtomically(
    request: IdempotencyRequest,
    write: ForecastDecisionWrite,
    response: string,
  ): Promise<string> {
    const parts = decodeOccurrenceId(write.resolution.occurrenceId);
    if (parts.source !== 'recurrence') {
      return Promise.reject(new ForecastOccurrenceNotRecurrenceError());
    }
    return this.resolveAtomically(
      request,
      write.resolution,
      write.supersedes,
      write.auditEvents,
      response,
      () => Promise.resolve(),
    );
  }

  /** Undoes a discard or a reschedule (US-063); no transaction involved. */
  public reopenAtomically(
    occurrenceId: string,
    ownerId: string,
    state: ForecastOccurrenceDecision,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      replaced: ForecastOccurrenceResolution | null,
    ) => ForecastReopenWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const parts = decodeOccurrenceId(occurrenceId);
    return this.transactions.run(async () => {
      const client = this.transactions.transactionClient;
      const row = await lockActiveResolution(client, parts, ownerId, state);
      if (row === null) return null;
      if (row.version !== expectedVersion) {
        throw new ForecastRealizationVersionConflictError();
      }
      const replacedRow = await findReplaced(client, row.id, ownerId);
      const write = build(
        restore(row),
        replacedRow === null ? null : restore(replacedRow),
      );
      const resolution = write.resolution.toSnapshot();
      const updated = await client.forecastOccurrenceResolution.updateMany({
        data: { undoneAt: resolution.undoneAt, version: resolution.version },
        where: { id: row.id, ownerId, undoneAt: null, version: row.version },
      });
      if (updated.count !== 1) {
        throw new ForecastRealizationVersionConflictError();
      }
      await reactivate(client, replacedRow, write.reactivated, ownerId);
      for (const event of write.auditEvents) {
        await insertFinancialAuditEvent(client, event);
      }
      return write.resolution;
    });
  }

  /**
   * Claims the key, locks the source, checks the occurrence and its active
   * resolution (none, or exactly the reschedule being replaced), then
   * writes everything in one transaction.
   */
  private async resolveAtomically(
    request: IdempotencyRequest,
    created: ForecastOccurrenceResolution,
    supersedes: ForecastOccurrenceResolution | null,
    auditEvents: readonly FinancialAuditEvent[],
    response: string,
    beforeInsert: (
      client: TransactionClient,
      occurrence: ProjectedOccurrence,
    ) => Promise<void>,
  ): Promise<string> {
    try {
      return await forecastWriteGuard(
        this.transactions.run(async () => {
          const client = this.transactions.transactionClient;
          const replayed = await claimIdempotencyKey(client, request);
          if (replayed !== null) return replayed;
          const resolution = created.toSnapshot();
          const parts = decodeOccurrenceId(resolution.occurrenceId);
          const located = await lockAndResolve(client, parts, request.ownerId);
          if (located === null) throw new ForecastOccurrenceNotFoundError();
          const active = await client.forecastOccurrenceResolution.findFirst({
            select: {
              id: true,
              rescheduledOn: true,
              state: true,
              version: true,
            },
            where: activeWhere(parts, request.ownerId),
          });
          const replaced = supersedes?.toSnapshot() ?? null;
          if (replaced === null) {
            if (active !== null) {
              throw new ForecastOccurrenceAlreadyResolvedError();
            }
          } else {
            if (active === null) {
              throw new ForecastRealizationVersionConflictError();
            }
            if (active.id !== replaced.id || active.state !== 'rescheduled') {
              throw new ForecastOccurrenceAlreadyResolvedError();
            }
            // The caller undid `supersedes`: it is one version ahead.
            if (active.version !== replaced.version - 1) {
              throw new ForecastRealizationVersionConflictError();
            }
          }
          const movedTo = active?.rescheduledOn ?? null;
          const occurrence =
            movedTo === null
              ? located
              : rescheduledProjected(
                  located,
                  CivilDate.parse(isoDate(movedTo)),
                );
          // The rule or the event changed after the form was read.
          if (
            JSON.stringify(snapshotOfProjected(occurrence)) !==
            JSON.stringify(resolution.projected)
          ) {
            throw new ForecastRealizationVersionConflictError();
          }
          if (replaced !== null) {
            const undone = await client.forecastOccurrenceResolution.updateMany(
              {
                data: {
                  undoneAt: replaced.undoneAt,
                  version: replaced.version,
                },
                where: {
                  id: replaced.id,
                  ownerId: request.ownerId,
                  undoneAt: null,
                  version: replaced.version - 1,
                },
              },
            );
            if (undone.count !== 1) {
              throw new ForecastRealizationVersionConflictError();
            }
          }
          await beforeInsert(client, occurrence);
          await client.forecastOccurrenceResolution.create({
            data: {
              createdAt: resolution.createdAt,
              forecastEventId: resolution.forecastEventId,
              id: resolution.id,
              ownerId: resolution.ownerId,
              projectedSnapshot: resolution.projected,
              rescheduledOn:
                resolution.rescheduledOn === null
                  ? null
                  : civilDate(resolution.rescheduledOn),
              ruleId: resolution.ruleId,
              ruleVersion: resolution.ruleVersion,
              scheduledOn:
                resolution.scheduledOn === null
                  ? null
                  : civilDate(resolution.scheduledOn),
              source: resolution.source,
              state: resolution.state,
              transactionId: resolution.transactionId,
              undoneAt: resolution.undoneAt,
              version: resolution.version,
            },
          });
          if (replaced !== null) {
            // Linked after the insert: the key references the new row.
            await client.forecastOccurrenceResolution.update({
              data: { replacedById: resolution.id },
              where: { id: replaced.id },
            });
          }
          for (const event of auditEvents) {
            await insertFinancialAuditEvent(client, event);
          }
          await storeIdempotentResponse(client, request, response);
          return response;
        }),
        {
          reference: () =>
            new InvalidForecastRealizationReferenceError('reference'),
          rejected: () =>
            new InvalidOccurrenceResolutionError(
              'PostgreSQL refused the realization.',
            ),
        },
      );
    } catch (error) {
      throw resolvedRace(error);
    }
  }

  public undoAtomically(
    occurrenceId: string,
    ownerId: string,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      transaction: Transaction,
      replaced?: ForecastOccurrenceResolution | null,
    ) => ForecastUndoWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const parts = decodeOccurrenceId(occurrenceId);
    return this.transactions.run(async () => {
      const client = this.transactions.transactionClient;
      const row = await lockActiveResolution(
        client,
        parts,
        ownerId,
        'confirmed',
      );
      if (row === null) return null;
      if (row.version !== expectedVersion) {
        throw new ForecastRealizationVersionConflictError();
      }
      if (row.transactionId === null) {
        throw new InvalidOccurrenceResolutionError(
          'Only a confirmation can be undone here.',
        );
      }
      const entryRow = await client.transaction.findFirstOrThrow({
        where: { id: row.transactionId, ownerId },
      });
      const replacedRow = await findReplaced(client, row.id, ownerId);
      const write = build(
        restore(row),
        restoreEntry(entryRow),
        replacedRow === null ? null : restore(replacedRow),
      );
      const resolution = write.resolution.toSnapshot();
      const updated = await client.forecastOccurrenceResolution.updateMany({
        data: { undoneAt: resolution.undoneAt, version: resolution.version },
        where: { id: row.id, ownerId, undoneAt: null, version: row.version },
      });
      if (updated.count !== 1) {
        throw new ForecastRealizationVersionConflictError();
      }
      // After the undo above, so the one-active-per-date index holds.
      await reactivate(client, replacedRow, write.reactivated ?? null, ownerId);
      const entry = write.transaction.toSnapshot();
      const saved = await client.transaction.updateMany({
        data: {
          lifecycle: entry.lifecycle,
          trashedAt: entry.trashedAt,
          updatedAt: entry.updatedAt,
          version: entry.version,
        },
        where: { id: entry.id, ownerId, version: entryRow.version },
      });
      if (saved.count !== 1) {
        throw new ForecastRealizationVersionConflictError();
      }
      for (const event of write.auditEvents) {
        await insertFinancialAuditEvent(client, event);
      }
      return write.resolution;
    });
  }
}

/**
 * The reschedule `id` replaced (US-063). The source is already locked, so
 * no other write can touch it.
 */
function findReplaced(
  client: TransactionClient,
  id: string,
  ownerId: string,
): Promise<PersistedResolution | null> {
  return client.forecastOccurrenceResolution.findFirst({
    where: { ownerId, replacedById: id, state: 'rescheduled' },
  });
}

/** Brings the replaced reschedule back and drops its link. */
async function reactivate(
  client: TransactionClient,
  row: PersistedResolution | null,
  reactivated: ForecastOccurrenceResolution | null,
  ownerId: string,
): Promise<void> {
  if (row === null || reactivated === null) return;
  const snapshot = reactivated.toSnapshot();
  if (snapshot.id !== row.id || snapshot.undoneAt !== null) {
    throw new InvalidOccurrenceResolutionError(
      'Only the replaced reschedule can be reactivated.',
    );
  }
  const updated = await client.forecastOccurrenceResolution.updateMany({
    data: { replacedById: null, undoneAt: null, version: snapshot.version },
    where: {
      id: row.id,
      ownerId,
      replacedById: { not: null },
      version: row.version,
    },
  });
  if (updated.count !== 1) {
    throw new ForecastRealizationVersionConflictError();
  }
}

/**
 * Locks the source first (the order of every resolution write), then the
 * active resolution of the occurrence in `state` FOR UPDATE; null when the
 * occurrence has none in that state.
 */
async function lockActiveResolution(
  client: TransactionClient,
  parts: OccurrenceIdParts,
  ownerId: string,
  state: OccurrenceResolutionState,
): Promise<PersistedResolution | null> {
  if (parts.source === 'recurrence') {
    await lockRecurrenceRule(client, parts.ruleId, ownerId);
  } else {
    await lockForecastEvent(client, parts.eventId, ownerId);
  }
  const found = await client.forecastOccurrenceResolution.findFirst({
    select: { id: true },
    where: { ...activeWhere(parts, ownerId), state },
  });
  if (found === null) return null;
  await client.$queryRaw`
    SELECT "id" FROM "forecast_occurrence_resolutions"
    WHERE "id" = ${found.id}::uuid AND "owner_id" = ${ownerId}::uuid
    FOR UPDATE
  `;
  const row = await client.forecastOccurrenceResolution.findUniqueOrThrow({
    where: { id: found.id },
  });
  return row.undoneAt === null && row.state === state ? row : null;
}

/** Locks the rule or the event FOR UPDATE and resolves the occurrence. */
async function lockAndResolve(
  client: TransactionClient,
  parts: OccurrenceIdParts,
  ownerId: string,
): Promise<ProjectedOccurrence | null> {
  if (parts.source === 'recurrence') {
    const rule = await lockRecurrenceRule(client, parts.ruleId, ownerId);
    return rule === null ? null : resolveOccurrence(rule, parts);
  }
  const event = await lockForecastEvent(client, parts.eventId, ownerId);
  return event === null ? null : resolveEventOccurrence(event, parts);
}

/**
 * Checks the account again under a share lock: it must still be the
 * holder's, active and in the entry currency. An archive or trash that
 * raced the confirmation waits for it, or is seen here (L1).
 */
async function lockUsableAccount(
  client: TransactionClient,
  transaction: Transaction,
  ownerId: string,
): Promise<void> {
  const currency = transaction.amount.currency;
  const rows = await client.$queryRaw<
    { lifecycle: string; currency_code: string; scale: number }[]
  >`
    SELECT "lifecycle"::text AS "lifecycle", "currency_code",
           "currency_minor_unit_scale"::int AS "scale"
    FROM "accounts"
    WHERE "id" = ${transaction.accountId}::uuid
      AND "owner_id" = ${ownerId}::uuid
    FOR SHARE
  `;
  const [account] = rows;
  if (
    account?.lifecycle !== 'active' ||
    account.currency_code !== currency.code ||
    account.scale !== currency.minorUnitScale
  ) {
    throw new InvalidForecastRealizationReferenceError('account');
  }
}

/** A concurrent confirmation that passed the lock check lost the race. */
function resolvedRace(error: unknown): unknown {
  return isUniqueViolation(error, 'forecast_occurrence_resolutions') ||
    isUniqueViolation(error, 'ForecastOccurrenceResolution')
    ? new ForecastOccurrenceAlreadyResolvedError()
    : error;
}

/**
 * The active resolution of an occurrence. A recurrence date is matched by
 * rule + date and never by version: the date may have moved to a later
 * version since it was confirmed (INV-021).
 */
function activeWhere(
  parts: OccurrenceIdParts,
  ownerId: string,
): Prisma.ForecastOccurrenceResolutionWhereInput {
  return parts.source === 'recurrence'
    ? {
        ownerId,
        ruleId: parts.ruleId,
        scheduledOn: civilDate(parts.scheduledOn.toString()),
        source: 'recurrence',
        undoneAt: null,
      }
    : {
        forecastEventId: parts.eventId,
        ownerId,
        source: 'event',
        undoneAt: null,
      };
}

async function insertEntry(
  client: TransactionClient,
  transaction: Transaction,
  timeZone: string,
  subscription: boolean,
): Promise<void> {
  const entry = transaction.toSnapshot();
  await client.transaction.create({
    data: {
      accountId: entry.accountId,
      amountMinorUnits: transaction.amount.toMinorUnits().toString(),
      archivedAt: entry.archivedAt,
      categoryId: entry.categoryId ?? null,
      costCenterId: entry.costCenterId ?? null,
      counterpartyId: entry.counterpartyId ?? null,
      counterpartyName: entry.counterpartyName ?? null,
      createdAt: entry.createdAt,
      currencyCode: entry.amount.currency.code,
      currencyMinorUnitScale: entry.amount.currency.minorUnitScale,
      description: entry.description,
      id: entry.id,
      isSubscription: subscription,
      kind: entry.kind,
      lifecycle: entry.lifecycle,
      observations: entry.observations,
      occurredAt: entry.occurredAt,
      ownerId: entry.ownerId,
      subcategoryId: entry.subcategoryId ?? null,
      timeZone,
      trashedAt: entry.trashedAt,
      updatedAt: entry.updatedAt,
      version: entry.version,
    },
  });
}

function restoreEntry(row: PersistedTransaction): Transaction {
  return Transaction.restore({
    accountId: row.accountId,
    amount: {
      amount: minorUnitsToDecimal(
        row.amountMinorUnits.toFixed(0),
        row.currencyMinorUnitScale,
      ),
      currency: {
        code: row.currencyCode,
        minorUnitScale: row.currencyMinorUnitScale,
      },
    },
    archivedAt: row.archivedAt,
    categoryId: row.categoryId,
    costCenterId: row.costCenterId,
    counterpartyId: row.counterpartyId,
    counterpartyName: row.counterpartyName,
    createdAt: row.createdAt,
    description: row.description,
    eliminatedAt: row.eliminatedAt,
    id: row.id,
    kind: row.kind,
    lifecycle: row.lifecycle,
    observations: row.observations,
    occurredAt: row.occurredAt,
    ownerId: row.ownerId,
    subcategoryId: row.subcategoryId,
    trashedAt: row.trashedAt,
    updatedAt: row.updatedAt,
    version: row.version,
  });
}

function restore(row: PersistedResolution): ForecastOccurrenceResolution {
  const occurrenceId =
    row.source === 'event' && row.forecastEventId !== null
      ? encodeEventOccurrenceId(row.forecastEventId)
      : encodeRecurrenceOccurrenceId(
          row.ruleId ?? '',
          row.ruleVersion ?? 0,
          CivilDate.parse(isoDate(row.scheduledOn ?? new Date(Number.NaN))),
        );
  return ForecastOccurrenceResolution.restore({
    createdAt: row.createdAt,
    forecastEventId: row.forecastEventId,
    id: row.id,
    occurrenceId,
    ownerId: row.ownerId,
    projected: row.projectedSnapshot as unknown as ProjectedOccurrenceSnapshot,
    rescheduledOn:
      row.rescheduledOn === null ? null : isoDate(row.rescheduledOn),
    ruleId: row.ruleId,
    ruleVersion: row.ruleVersion,
    scheduledOn: row.scheduledOn === null ? null : isoDate(row.scheduledOn),
    source: row.source === 'event' ? 'event' : 'recurrence',
    state: row.state as OccurrenceResolutionState,
    transactionId: row.transactionId,
    undoneAt: row.undoneAt,
    version: row.version,
  });
}

/** A civil date stored as a PostgreSQL DATE, read back at UTC midnight. */
function civilDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function minorUnitsToDecimal(minorUnits: string, scale: number): string {
  if (scale === 0) return minorUnits;
  const negative = minorUnits.startsWith('-');
  const digits = (negative ? minorUnits.slice(1) : minorUnits).padStart(
    scale + 1,
    '0',
  );
  const integer = digits.slice(0, -scale);
  const fraction = digits.slice(-scale);
  return `${negative ? '-' : ''}${integer}.${fraction}`;
}

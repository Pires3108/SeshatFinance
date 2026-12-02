import {
  ForecastEventVersionConflictError,
  ForecastOccurrenceAlreadyResolvedError,
  InvalidForecastEventReferenceError,
  type ArchiveCandidateCursor,
  type ExpiredOptionalEventReader,
  type ForecastEventProjectionReader,
  type ForecastEventRepository,
  type ForecastEventWrite,
  type IdempotencyRequest,
  type OverdueEventReader,
} from '@seshat/application';
import {
  Currency,
  type CivilDate,
  InvalidForecastEventError,
  ForecastEvent,
  Money,
  type ForecastEventKind,
  type ForecastEventLifecycle,
  type ForecastWindow,
} from '@seshat/domain';

import { insertFinancialAuditEvent } from '../audit/index.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';
import { PrismaTransactionRunner } from '../prisma/prisma-transaction-runner.js';
import { forecastWriteGuard } from './forecast-write-errors.js';

type PersistedEvent = Prisma.ForecastEventGetPayload<object>;

/** Most events one list returns; the paginated pending list is US-063. */
const MAX_LISTED_EVENTS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A due instant is never before 10:00 UTC of the day before its due date
 * (zones reach UTC+14), so an event 14 days past due has a due date on or
 * before the UTC date of `now - 13 days`. The job checks each candidate
 * exactly with isArchiveDue.
 */
const ARCHIVE_CANDIDATE_MARGIN_DAYS = 13;

/** Future events (US-061, ADR-045). They never touch a balance (INV-020). */
export class PrismaForecastEventRepository
  implements
    ForecastEventRepository,
    ForecastEventProjectionReader,
    ExpiredOptionalEventReader,
    OverdueEventReader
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

  public async findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ForecastEvent | null> {
    const row = await this.client.forecastEvent.findFirst({
      where: { id, ownerId },
    });
    return row === null ? null : restore(row);
  }

  /** Dated events by due date first, then undated ones by creation. */
  public async listForOwner(
    ownerId: string,
    lifecycle: ForecastEventLifecycle,
  ): Promise<readonly ForecastEvent[]> {
    const rows = await this.client.forecastEvent.findMany({
      orderBy: [
        { dueOn: { nulls: 'last', sort: 'asc' } },
        { createdAt: 'asc' },
        { id: 'asc' },
      ],
      take: MAX_LISTED_EVENTS,
      where: { lifecycle, ownerId },
    });
    return rows.map(restore);
  }

  /**
   * Active events due inside the window, at most `limit + 1` so the source
   * can refuse an oversized window instead of truncating it.
   */
  public async listForProjection(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly ForecastEvent[]> {
    const rows = await this.client.forecastEvent.findMany({
      orderBy: [{ dueOn: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      where: {
        dueOn: {
          gte: civilDate(window.from.toString()),
          lt: civilDate(window.toExclusive.toString()),
        },
        lifecycle: 'active',
        ownerId,
      },
    });
    return rows.map(restore);
  }

  /**
   * Archive job candidates (US-063), across holders: stored active,
   * optional, dated, without an active realization, oldest due date first.
   */
  public async listArchiveCandidates(
    now: Date,
    limit: number,
    after: ArchiveCandidateCursor | null,
  ): Promise<readonly ForecastEvent[]> {
    const latest = new Date(
      now.getTime() - ARCHIVE_CANDIDATE_MARGIN_DAYS * DAY_MS,
    );
    const afterDue = after === null ? null : civilDate(after.dueOn);
    const rows = await this.client.forecastEvent.findMany({
      orderBy: [{ dueOn: 'asc' }, { id: 'asc' }],
      take: limit,
      where: {
        dueOn: { lte: civilDate(isoDate(latest)) },
        lifecycle: 'active',
        mandatory: false,
        resolutions: { none: { undoneAt: null } },
        ...(after === null || afterDue === null
          ? {}
          : {
              OR: [
                { dueOn: { gt: afterDue } },
                { dueOn: afterDue, id: { gt: after.id } },
              ],
            }),
      },
    });
    return rows.map(restore);
  }

  /**
   * Overdue candidates for the pending list (US-063, INV-024): stored
   * active, dated, not realized, due inside the window; optional ones only
   * from `optionalFrom`. By due date then id, at most `limit + 1`.
   */
  public async listOverdueCandidates(
    ownerId: string,
    window: ForecastWindow,
    optionalFrom: CivilDate,
    limit: number,
  ): Promise<readonly ForecastEvent[]> {
    const rows = await this.client.forecastEvent.findMany({
      orderBy: [{ dueOn: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      where: {
        dueOn: {
          gte: civilDate(window.from.toString()),
          lt: civilDate(window.toExclusive.toString()),
        },
        lifecycle: 'active',
        OR: [
          { mandatory: true },
          { dueOn: { gte: civilDate(optionalFrom.toString()) } },
        ],
        ownerId,
        resolutions: { none: { undoneAt: null } },
      },
    });
    return rows.map(restore);
  }

  public insertAtomically(
    request: IdempotencyRequest,
    write: ForecastEventWrite,
    serialize: (event: ForecastEvent) => string,
  ): Promise<string> {
    return referenceGuard(
      this.transactions.run(async () => {
        const client = this.transactions.transactionClient;
        const replayed = await claimIdempotencyKey(client, request);
        if (replayed !== null) return replayed;
        const value = write.event.toSnapshot();
        await client.forecastEvent.create({
          data: {
            ...columns(write.event),
            createdAt: value.createdAt,
            id: value.id,
            ownerId: value.ownerId,
            timeZone: value.timeZone,
          },
        });
        for (const auditEvent of write.auditEvents) {
          await insertFinancialAuditEvent(client, auditEvent);
        }
        const response = serialize(write.event);
        await storeIdempotentResponse(client, request, response);
        return response;
      }),
    );
  }

  public saveAtomically(
    id: string,
    ownerId: string,
    expectedVersion: number,
    build: (event: ForecastEvent) => ForecastEventWrite,
  ): Promise<ForecastEvent | null> {
    return referenceGuard(
      this.transactions.run(async () => {
        const client = this.transactions.transactionClient;
        const [locked] = await client.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "forecast_events"
          WHERE "id" = ${id}::uuid AND "owner_id" = ${ownerId}::uuid
          FOR UPDATE
        `;
        if (locked === undefined) return null;
        const row = await client.forecastEvent.findUniqueOrThrow({
          where: { id: locked.id },
        });
        if (row.version !== expectedVersion) {
          throw new ForecastEventVersionConflictError();
        }
        // A realized event changes only through its occurrence (US-062):
        // undo the realization first. The confirmation locks this same row.
        const realized = await client.forecastOccurrenceResolution.findFirst({
          select: { id: true },
          where: { forecastEventId: id, ownerId, undoneAt: null },
        });
        if (realized !== null) {
          throw new ForecastOccurrenceAlreadyResolvedError();
        }
        const write = build(restore(row));
        if (write.event.id !== id || !write.event.isOwnedBy(ownerId)) {
          throw new ForecastEventVersionConflictError();
        }
        const updated = await client.forecastEvent.updateMany({
          data: columns(write.event),
          where: { id, ownerId, version: row.version },
        });
        if (updated.count !== 1) throw new ForecastEventVersionConflictError();
        for (const auditEvent of write.auditEvents) {
          await insertFinancialAuditEvent(client, auditEvent);
        }
        return write.event;
      }),
    );
  }
}

function referenceGuard<T>(write: Promise<T>): Promise<T> {
  return forecastWriteGuard(write, {
    reference: () => new InvalidForecastEventReferenceError('reference'),
    rejected: () =>
      new InvalidForecastEventError('PostgreSQL refused the future event.'),
  });
}

type EventColumns = Readonly<{
  accountId: string | null;
  amountMinorUnits: string;
  archivedAt: Date | null;
  categoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  dueAt: Date | null;
  dueOn: Date | null;
  kind: string;
  lifecycle: string;
  mandatory: boolean;
  subcategoryId: string | null;
  trashedAt: Date | null;
  updatedAt: Date;
  version: number;
}>;

function columns(event: ForecastEvent): EventColumns {
  const value = event.toSnapshot();
  return {
    accountId: value.accountId,
    amountMinorUnits: Money.restore(value.amount).toMinorUnits().toString(),
    archivedAt: value.archivedAt,
    categoryId: value.categoryId,
    costCenterId: value.costCenterId,
    counterpartyId: value.counterpartyId,
    counterpartyName: value.counterpartyName,
    currencyCode: value.amount.currency.code,
    currencyMinorUnitScale: value.amount.currency.minorUnitScale,
    description: value.description,
    dueAt: value.dueAt,
    dueOn: value.dueOn === null ? null : civilDate(value.dueOn),
    kind: value.kind,
    lifecycle: value.lifecycle,
    mandatory: value.mandatory,
    subcategoryId: value.subcategoryId,
    trashedAt: value.trashedAt,
    updatedAt: value.updatedAt,
    version: value.version,
  };
}

/**
 * Reads an owned event inside a transaction after locking it FOR UPDATE, for
 * writes that must serialize with the event (US-062 confirmations).
 */
export async function lockForecastEvent(
  client: Prisma.TransactionClient,
  id: string,
  ownerId: string,
): Promise<ForecastEvent | null> {
  const [locked] = await client.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "forecast_events"
    WHERE "id" = ${id}::uuid AND "owner_id" = ${ownerId}::uuid
    FOR UPDATE
  `;
  if (locked === undefined) return null;
  return restore(
    await client.forecastEvent.findUniqueOrThrow({ where: { id: locked.id } }),
  );
}

function restore(row: PersistedEvent): ForecastEvent {
  const currency = Currency.create(
    row.currencyCode,
    row.currencyMinorUnitScale,
  );
  return ForecastEvent.restore({
    accountId: row.accountId,
    amount: Money.fromMinorUnits(
      BigInt(row.amountMinorUnits.toFixed(0)),
      currency,
    ).toSnapshot(),
    archivedAt: row.archivedAt,
    categoryId: row.categoryId,
    costCenterId: row.costCenterId,
    counterpartyId: row.counterpartyId,
    counterpartyName: row.counterpartyName,
    createdAt: row.createdAt,
    description: row.description,
    dueAt: row.dueAt,
    dueOn: row.dueOn === null ? null : isoDate(row.dueOn),
    id: row.id,
    kind: row.kind as ForecastEventKind,
    lifecycle: row.lifecycle as ForecastEventLifecycle,
    mandatory: row.mandatory,
    ownerId: row.ownerId,
    subcategoryId: row.subcategoryId,
    timeZone: row.timeZone,
    trashedAt: row.trashedAt,
    updatedAt: row.updatedAt,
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

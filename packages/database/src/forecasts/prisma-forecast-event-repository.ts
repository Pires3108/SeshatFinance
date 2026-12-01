import {
  ForecastEventVersionConflictError,
  InvalidForecastEventReferenceError,
  type ForecastEventProjectionReader,
  type ForecastEventRepository,
  type ForecastEventWrite,
  type IdempotencyRequest,
} from '@seshat/application';
import {
  Currency,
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

type PersistedEvent = Prisma.ForecastEventGetPayload<object>;

/** Most events one list returns; the paginated pending list is US-063. */
const MAX_LISTED_EVENTS = 1000;

/** Future events (US-061, ADR-045). They never touch a balance (INV-020). */
export class PrismaForecastEventRepository
  implements ForecastEventRepository, ForecastEventProjectionReader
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
        await insertFinancialAuditEvent(client, write.auditEvent);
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
        const write = build(restore(row));
        if (write.event.id !== id || !write.event.isOwnedBy(ownerId)) {
          throw new ForecastEventVersionConflictError();
        }
        const updated = await client.forecastEvent.updateMany({
          data: columns(write.event),
          where: { id, ownerId, version: row.version },
        });
        if (updated.count !== 1) throw new ForecastEventVersionConflictError();
        await insertFinancialAuditEvent(client, write.auditEvent);
        return write.event;
      }),
    );
  }
}

/**
 * A reference that vanished or belongs to another holder fails the composite
 * foreign key (P2003 / 23503); it is reported as an unavailable reference.
 */
async function referenceGuard<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      throw new InvalidForecastEventReferenceError('reference');
    }
    throw error;
  }
}

function isForeignKeyViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  const text = error instanceof Error ? error.message : '';
  return (
    code === 'P2003' ||
    code === '23503' ||
    text.includes('23503') ||
    /foreign key constraint/iu.test(text)
  );
}

/** Every mutable column; id, owner, zone and creation never change. */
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

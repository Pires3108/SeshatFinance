import {
  ForecastSourceLimitError,
  InvalidRecurrenceReferenceError,
  MAX_PROJECTION_RULES,
  RecurrenceRuleVersionConflictError,
  type IdempotencyRequest,
  type RecurrenceProjectionReader,
  type RecurrenceRuleRepository,
  type RecurrenceRuleWrite,
} from '@seshat/application';
import {
  Currency,
  InvalidRecurrenceRuleError,
  Money,
  RecurrenceRule,
  type ForecastWindow,
  type RecurrenceCustomUnit,
  type RecurrenceFrequency,
  type RecurrenceKind,
  type RecurrenceMissingDayPolicy,
  type RecurrenceRuleLifecycle,
  type RecurrenceRuleVersionSnapshot,
  type RecurrenceVersionStatus,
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

type QueryClient = PrismaClient | Prisma.TransactionClient;

const ruleInclude = {
  versions: { orderBy: { ruleVersion: 'asc' } },
} as const satisfies Prisma.RecurrenceRuleInclude;

type PersistedRule = Prisma.RecurrenceRuleGetPayload<{
  include: typeof ruleInclude;
}>;
type PersistedVersion = PersistedRule['versions'][number];

const MAX_RULES = 500;

/** Rules and their append-only versions (US-059, ADR-045). */
export class PrismaRecurrenceRuleRepository
  implements RecurrenceRuleRepository, RecurrenceProjectionReader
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
  ): Promise<RecurrenceRule | null> {
    const row = await this.client.recurrenceRule.findFirst({
      include: ruleInclude,
      where: { id, ownerId },
    });
    return row === null ? null : restore(row);
  }

  /** Active and ended rules by default; trashed only when asked. */
  public async listForOwner(
    ownerId: string,
    lifecycle?: RecurrenceRuleLifecycle,
  ): Promise<readonly RecurrenceRule[]> {
    const rows = await this.client.recurrenceRule.findMany({
      include: ruleInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_RULES,
      where: {
        lifecycle: lifecycle ?? { not: 'trashed' },
        ownerId,
      },
    });
    return rows.map(restore);
  }

  /**
   * Rules that can project into the window (ADR-045): owner-scoped, started
   * before its end, and active or ended on or after its start. Never
   * truncated: more than MAX_PROJECTION_RULES throws.
   */
  public async listForProjection(
    ownerId: string,
    window: ForecastWindow,
  ): Promise<readonly RecurrenceRule[]> {
    const rows = await this.client.recurrenceRule.findMany({
      include: ruleInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_PROJECTION_RULES + 1,
      where: {
        OR: [
          { lifecycle: 'active' },
          {
            endedOn: { gte: civilDate(window.from.toString()) },
            lifecycle: 'ended',
          },
        ],
        ownerId,
        startOn: { lt: civilDate(window.toExclusive.toString()) },
      },
    });
    if (rows.length > MAX_PROJECTION_RULES) {
      throw new ForecastSourceLimitError(MAX_PROJECTION_RULES);
    }
    return rows.map(restore);
  }

  public insertAtomically(
    request: IdempotencyRequest,
    write: RecurrenceRuleWrite,
    serialize: (rule: RecurrenceRule) => string,
  ): Promise<string> {
    return referenceGuard(
      this.transactions.run(async () => {
        const client = this.transactions.transactionClient;
        const replayed = await claimIdempotencyKey(client, request);
        if (replayed !== null) return replayed;
        const value = write.rule.toSnapshot();
        await client.recurrenceRule.create({
          data: {
            ...columns(write.rule),
            createdAt: value.createdAt,
            id: value.id,
            startOn: civilDate(value.startOn),
            timeZone: value.timeZone,
          },
        });
        await insertVersions(client, write.rule, 0);
        await insertFinancialAuditEvent(client, write.auditEvent);
        const response = serialize(write.rule);
        await storeIdempotentResponse(client, request, response);
        return response;
      }),
    );
  }

  public saveAtomically(
    id: string,
    ownerId: string,
    expectedVersion: number,
    build: (rule: RecurrenceRule) => RecurrenceRuleWrite,
  ): Promise<RecurrenceRule | null> {
    return referenceGuard(
      this.transactions.run(async () => {
        const client = this.transactions.transactionClient;
        const [locked] = await client.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "recurrence_rules"
        WHERE "id" = ${id}::uuid AND "owner_id" = ${ownerId}::uuid
        FOR UPDATE
      `;
        if (locked === undefined) return null;
        const row = await client.recurrenceRule.findUniqueOrThrow({
          include: ruleInclude,
          where: { id: locked.id },
        });
        if (row.version !== expectedVersion) {
          throw new RecurrenceRuleVersionConflictError();
        }
        const write = build(restore(row));
        const updated = await client.recurrenceRule.updateMany({
          data: columns(write.rule),
          where: { id, ownerId, version: row.version },
        });
        if (updated.count !== 1) throw new RecurrenceRuleVersionConflictError();
        await insertVersions(client, write.rule, row.versions.length);
        await insertFinancialAuditEvent(client, write.auditEvent);
        return write.rule;
      }),
    );
  }
}

function referenceGuard<T>(write: Promise<T>): Promise<T> {
  return forecastWriteGuard(write, {
    reference: () => new InvalidRecurrenceReferenceError('reference'),
    rejected: () =>
      new InvalidRecurrenceRuleError('PostgreSQL refused the recurrence rule.'),
  });
}

function columns(rule: RecurrenceRule): {
  endedOn: Date | null;
  lifecycle: string;
  ownerId: string;
  updatedAt: Date;
  version: number;
} {
  const value = rule.toSnapshot();
  return {
    endedOn: value.endedOn === null ? null : civilDate(value.endedOn),
    lifecycle: value.lifecycle,
    ownerId: value.ownerId,
    updatedAt: value.updatedAt,
    version: value.version,
  };
}

/** Appends the versions numbered after `persisted`; never rewrites one. */
async function insertVersions(
  client: QueryClient,
  rule: RecurrenceRule,
  persisted: number,
): Promise<void> {
  const added = rule.versions.filter((item) => item.number > persisted);
  if (added.length === 0) return;
  await client.recurrenceRuleVersion.createMany({
    data: added.map((item) => ({
      accountId: item.accountId,
      amountMinorUnits: Money.restore(item.amount).toMinorUnits().toString(),
      categoryId: item.categoryId,
      costCenterId: item.costCenterId,
      counterpartyId: item.counterpartyId,
      counterpartyName: item.counterpartyName,
      createdAt: item.createdAt,
      currencyCode: item.amount.currency.code,
      currencyMinorUnitScale: item.amount.currency.minorUnitScale,
      customUnit: item.customUnit,
      description: item.description,
      effectiveFrom: civilDate(item.effectiveFrom),
      endOn: item.endOn === null ? null : civilDate(item.endOn),
      frequency: item.frequency,
      intervalCount: item.intervalCount,
      kind: item.kind,
      isSubscription: item.subscription,
      mandatory: item.mandatory,
      missingDayPolicy: item.missingDayPolicy,
      occurrenceCount: item.occurrenceCount,
      ownerId: rule.ownerId,
      ruleId: rule.id,
      ruleVersion: item.number,
      status: item.status,
      subcategoryId: item.subcategoryId,
    })),
  });
}

/**
 * Reads an owned rule inside a transaction after locking it FOR UPDATE, for
 * writes that must serialize with the rule (US-062 confirmations).
 */
export async function lockRecurrenceRule(
  client: QueryClient,
  id: string,
  ownerId: string,
): Promise<RecurrenceRule | null> {
  const [locked] = await client.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "recurrence_rules"
    WHERE "id" = ${id}::uuid AND "owner_id" = ${ownerId}::uuid
    FOR UPDATE
  `;
  if (locked === undefined) return null;
  const row = await client.recurrenceRule.findUniqueOrThrow({
    include: ruleInclude,
    where: { id: locked.id },
  });
  return restore(row);
}

function restore(row: PersistedRule): RecurrenceRule {
  return RecurrenceRule.restore({
    createdAt: row.createdAt,
    endedOn: row.endedOn === null ? null : isoDate(row.endedOn),
    id: row.id,
    lifecycle: row.lifecycle as RecurrenceRuleLifecycle,
    ownerId: row.ownerId,
    startOn: isoDate(row.startOn),
    timeZone: row.timeZone,
    updatedAt: row.updatedAt,
    version: row.version,
    versions: row.versions.map(restoreVersion),
  });
}

function restoreVersion(row: PersistedVersion): RecurrenceRuleVersionSnapshot {
  const currency = Currency.create(
    row.currencyCode,
    row.currencyMinorUnitScale,
  );
  return {
    accountId: row.accountId,
    amount: Money.fromMinorUnits(
      BigInt(row.amountMinorUnits.toFixed(0)),
      currency,
    ).toSnapshot(),
    categoryId: row.categoryId,
    costCenterId: row.costCenterId,
    counterpartyId: row.counterpartyId,
    counterpartyName: row.counterpartyName,
    createdAt: row.createdAt,
    customUnit: row.customUnit as RecurrenceCustomUnit | null,
    description: row.description,
    effectiveFrom: isoDate(row.effectiveFrom),
    endOn: row.endOn === null ? null : isoDate(row.endOn),
    frequency: row.frequency as RecurrenceFrequency,
    intervalCount: row.intervalCount,
    kind: row.kind as RecurrenceKind,
    mandatory: row.mandatory,
    missingDayPolicy: row.missingDayPolicy as RecurrenceMissingDayPolicy,
    number: row.ruleVersion,
    occurrenceCount: row.occurrenceCount,
    status: row.status as RecurrenceVersionStatus,
    subcategoryId: row.subcategoryId,
    subscription: row.isSubscription,
  };
}

/** A civil date stored as a PostgreSQL DATE, read back at UTC midnight. */
function civilDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function isoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

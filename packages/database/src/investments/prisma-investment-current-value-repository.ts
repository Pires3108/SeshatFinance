import {
  InvestmentCurrentValueVersionConflictError,
  InvestmentUnavailableForValueError,
  type IdempotencyRequest,
  type InvestmentCurrentValueRepository,
  type InvestmentCurrentValueWrite,
} from '@seshat/application';
import { Currency, InvestmentCurrentValue, Money } from '@seshat/domain';

import type { PrismaReadClient } from '../prisma/prisma-read-client.js';
import { insertFinancialAuditEvent } from '../audit/index.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';
import { PrismaTransactionRunner } from '../prisma/prisma-transaction-runner.js';

type QueryClient = PrismaClient | Prisma.TransactionClient;
type PersistedValue = Prisma.InvestmentCurrentValueGetPayload<object>;

export class PrismaInvestmentCurrentValueRepository implements InvestmentCurrentValueRepository {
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

  public async findForInvestment(
    investmentId: string,
    ownerId: string,
  ): Promise<InvestmentCurrentValue | null> {
    const row = await readValue(this.client, investmentId, ownerId);
    return row === null ? null : restore(row);
  }

  public async listForOwner(
    ownerId: string,
    readClient: PrismaReadClient = this.client,
  ): Promise<readonly InvestmentCurrentValue[]> {
    const rows = await readClient.investmentCurrentValue.findMany({
      orderBy: { investmentId: 'asc' },
      where: { ownerId },
    });
    return rows.map(restore);
  }

  public saveAtomically(
    request: IdempotencyRequest,
    investmentId: string,
    expectedVersion: number,
    build: (
      current: InvestmentCurrentValue | null,
    ) => InvestmentCurrentValueWrite,
    serialize: (value: InvestmentCurrentValue) => string,
  ): Promise<string> {
    const ownerId = request.ownerId;
    return this.transactions.run(async () => {
      const client = this.transactions.transactionClient;
      const replayed = await claimIdempotencyKey(client, request);
      if (replayed !== null) return replayed;
      // Serializes value reports with events and lifecycle changes.
      const [locked] = await client.$queryRaw<{ lifecycle: string }[]>`
        SELECT "lifecycle" FROM "investments"
        WHERE "id" = ${investmentId}::uuid AND "owner_id" = ${ownerId}::uuid
        FOR UPDATE
      `;
      if (locked?.lifecycle !== 'active') {
        throw new InvestmentUnavailableForValueError();
      }
      const row = await readValue(client, investmentId, ownerId);
      const current = row === null ? null : restore(row);
      if ((current?.version ?? 0) !== expectedVersion) {
        throw new InvestmentCurrentValueVersionConflictError();
      }
      const write = build(current);
      await persist(client, write.value, expectedVersion);
      await insertFinancialAuditEvent(client, write.auditEvent);
      const response = serialize(write.value);
      await storeIdempotentResponse(client, request, response);
      return response;
    });
  }
}

function readValue(
  client: QueryClient,
  investmentId: string,
  ownerId: string,
): Promise<PersistedValue | null> {
  return client.investmentCurrentValue.findFirst({
    where: { investmentId: investmentId.toLowerCase(), ownerId },
  });
}

async function persist(
  client: QueryClient,
  value: InvestmentCurrentValue,
  expectedVersion: number,
): Promise<void> {
  const snapshot = value.toSnapshot();
  const amount = value.amount;
  const columns = {
    amountMinorUnits: amount.toMinorUnits().toString(),
    currencyCode: amount.currency.code,
    currencyMinorUnitScale: amount.currency.minorUnitScale,
    referenceDate: new Date(`${snapshot.referenceDate}T00:00:00.000Z`),
    updatedAt: snapshot.updatedAt,
    version: snapshot.version,
  };
  if (expectedVersion === 0) {
    await client.investmentCurrentValue.create({
      data: {
        ...columns,
        createdAt: snapshot.createdAt,
        investmentId: snapshot.investmentId,
        ownerId: snapshot.ownerId,
      },
    });
    return;
  }
  const updated = await client.investmentCurrentValue.updateMany({
    data: columns,
    where: {
      investmentId: snapshot.investmentId,
      ownerId: snapshot.ownerId,
      version: expectedVersion,
    },
  });
  if (updated.count !== 1) {
    throw new InvestmentCurrentValueVersionConflictError();
  }
}

function restore(row: PersistedValue): InvestmentCurrentValue {
  return InvestmentCurrentValue.restore({
    amount: Money.fromMinorUnits(
      BigInt(row.amountMinorUnits.toFixed(0)),
      Currency.create(row.currencyCode, row.currencyMinorUnitScale),
    ).toSnapshot(),
    createdAt: row.createdAt,
    investmentId: row.investmentId,
    ownerId: row.ownerId,
    referenceDate: row.referenceDate.toISOString().slice(0, 10),
    updatedAt: row.updatedAt,
    version: row.version,
  });
}

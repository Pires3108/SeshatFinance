import type {
  ForecastScenario,
  ForecastScenarioRepository,
  ForecastScenarioSummary,
  IdempotencyRequest,
} from '@seshat/application';
import type { FinancialAuditEvent } from '@seshat/domain';

import { insertFinancialAuditEvent } from '../audit/index.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';

const summaryFields = {
  id: true,
  name: true,
  version: true,
  baseVersion: true,
  from: true,
  to: true,
} satisfies Prisma.ForecastScenarioSelect;

type PersistedScenario = Prisma.ForecastScenarioGetPayload<object>;

export class PrismaForecastScenarioRepository implements ForecastScenarioRepository {
  public constructor(private readonly client: () => PrismaClient) {}

  public list(ownerId: string): Promise<readonly ForecastScenarioSummary[]> {
    return this.client().forecastScenario.findMany({
      where: { ownerId },
      select: summaryFields,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
  }

  public async find(
    ownerId: string,
    id: string,
  ): Promise<ForecastScenario | null> {
    const record = await this.client().forecastScenario.findUnique({
      where: { id, ownerId },
    });
    return record === null ? null : restore(record);
  }

  public replay(request: IdempotencyRequest): Promise<string | null> {
    return findActiveIdempotentResponse(this.client(), request);
  }

  public create(
    request: IdempotencyRequest,
    scenario: ForecastScenario,
    audit: FinancialAuditEvent,
  ): Promise<string> {
    return this.client().$transaction(async (transaction) => {
      const replay = await claimIdempotencyKey(transaction, request);
      if (replay !== null) return replay;
      await transaction.forecastScenario.create({
        data: {
          ...scenario,
          ownerId: request.ownerId,
          createdAt: request.requestedAt,
          revisions: {
            create: {
              version: scenario.version,
              hypotheses: scenario.hypotheses,
              createdAt: audit.occurredAt,
            },
          },
        },
      });
      // Store only the id. Replays resolve the current scenario through ownership
      // and cannot restore financial hypotheses after a deletion.
      await storeIdempotentResponse(transaction, request, scenario.id);
      await insertFinancialAuditEvent(transaction, audit);
      return scenario.id;
    });
  }

  public revise(
    ownerId: string,
    scenario: ForecastScenario,
    previousVersion: number,
    audit: FinancialAuditEvent,
  ): Promise<boolean> {
    return this.client().$transaction(async (transaction) => {
      const result = await transaction.forecastScenario.updateMany({
        where: { id: scenario.id, ownerId, version: previousVersion },
        data: { hypotheses: scenario.hypotheses, version: { increment: 1 } },
      });
      if (result.count === 0) return false;
      await transaction.forecastScenarioRevision.create({
        data: {
          ownerId,
          scenarioId: scenario.id,
          version: scenario.version,
          hypotheses: scenario.hypotheses,
          createdAt: audit.occurredAt,
        },
      });
      await insertFinancialAuditEvent(transaction, audit);
      return true;
    });
  }

  public delete(
    ownerId: string,
    id: string,
    version: number,
    audit: FinancialAuditEvent,
  ): Promise<boolean> {
    return this.client().$transaction(async (transaction) => {
      const result = await transaction.forecastScenario.deleteMany({
        where: { id, ownerId, version },
      });
      if (result.count === 0) return false;
      await insertFinancialAuditEvent(transaction, audit);
      return true;
    });
  }
}

function restore({
  id,
  name,
  version,
  baseVersion,
  from,
  to,
  hypotheses,
  baseTotals,
}: PersistedScenario): ForecastScenario {
  // Only this adapter writes these internal snapshots, using JSON object arrays
  // and the domain's explicit decimal-and-currency serialization.
  return {
    id,
    name,
    version,
    baseVersion,
    from,
    to,
    hypotheses: hypotheses as unknown as ForecastScenario['hypotheses'],
    baseTotals: baseTotals as unknown as ForecastScenario['baseTotals'],
  };
}

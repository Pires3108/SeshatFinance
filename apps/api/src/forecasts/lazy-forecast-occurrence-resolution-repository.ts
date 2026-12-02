import type {
  ForecastDecisionWrite,
  ForecastOccurrenceDecision,
  ForecastOccurrenceDecisionRepository,
  ForecastOccurrenceResolutionRepository,
  ForecastRealizationWrite,
  ForecastReopenWrite,
  ForecastUndoWrite,
  IdempotencyRequest,
  RescheduledOccurrenceRef,
} from '@seshat/application';
import type {
  ForecastOccurrenceResolution,
  ForecastWindow,
  ResolvedOccurrenceIds,
  Transaction,
} from '@seshat/domain';
import { PrismaForecastOccurrenceResolutionRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyForecastOccurrenceResolutionRepository
  implements
    ForecastOccurrenceResolutionRepository,
    ForecastOccurrenceDecisionRepository
{
  private repository: PrismaForecastOccurrenceResolutionRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return this.getRepository().findIdempotentResponse(request);
  }

  public findActiveForOccurrence(
    occurrenceId: string,
    ownerId: string,
  ): Promise<ForecastOccurrenceResolution | null> {
    return this.getRepository().findActiveForOccurrence(occurrenceId, ownerId);
  }

  public listActiveOccurrenceIds(
    ownerId: string,
    window: ForecastWindow,
  ): Promise<ResolvedOccurrenceIds> {
    return this.getRepository().listActiveOccurrenceIds(ownerId, window);
  }

  public listActiveEventRealizations(
    ownerId: string,
  ): Promise<ReadonlyMap<string, string>> {
    return this.getRepository().listActiveEventRealizations(ownerId);
  }

  public confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string> {
    return this.getRepository().confirmAtomically(request, write, response);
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
    return this.getRepository().undoAtomically(
      occurrenceId,
      ownerId,
      expectedVersion,
      build,
    );
  }

  public listActiveReschedules(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly RescheduledOccurrenceRef[]> {
    return this.getRepository().listActiveReschedules(ownerId, window, limit);
  }

  public decideAtomically(
    request: IdempotencyRequest,
    write: ForecastDecisionWrite,
    response: string,
  ): Promise<string> {
    return this.getRepository().decideAtomically(request, write, response);
  }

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
    return this.getRepository().reopenAtomically(
      occurrenceId,
      ownerId,
      state,
      expectedVersion,
      build,
    );
  }

  private getRepository(): PrismaForecastOccurrenceResolutionRepository {
    this.repository ??= new PrismaForecastOccurrenceResolutionRepository(
      this.prisma.get(),
    );
    return this.repository;
  }
}

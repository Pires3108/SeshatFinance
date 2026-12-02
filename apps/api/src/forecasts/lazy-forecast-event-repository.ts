import type {
  ForecastEventProjectionReader,
  ForecastEventRepository,
  ForecastEventWrite,
  IdempotencyRequest,
  OverdueEventReader,
} from '@seshat/application';
import type {
  CivilDate,
  ForecastEvent,
  ForecastEventLifecycle,
  ForecastWindow,
} from '@seshat/domain';
import { PrismaForecastEventRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyForecastEventRepository
  implements
    ForecastEventRepository,
    ForecastEventProjectionReader,
    OverdueEventReader
{
  private repository: PrismaForecastEventRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return this.getRepository().findIdempotentResponse(request);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ForecastEvent | null> {
    return this.getRepository().findByIdForOwner(id, ownerId);
  }

  public listForOwner(
    ownerId: string,
    lifecycle: ForecastEventLifecycle,
  ): Promise<readonly ForecastEvent[]> {
    return this.getRepository().listForOwner(ownerId, lifecycle);
  }

  public listForProjection(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly ForecastEvent[]> {
    return this.getRepository().listForProjection(ownerId, window, limit);
  }

  public listOverdueCandidates(
    ownerId: string,
    window: ForecastWindow,
    optionalFrom: CivilDate,
    limit: number,
  ): Promise<readonly ForecastEvent[]> {
    return this.getRepository().listOverdueCandidates(
      ownerId,
      window,
      optionalFrom,
      limit,
    );
  }

  public insertAtomically(
    request: IdempotencyRequest,
    write: ForecastEventWrite,
    serialize: (event: ForecastEvent) => string,
  ): Promise<string> {
    return this.getRepository().insertAtomically(request, write, serialize);
  }

  public saveAtomically(
    id: string,
    ownerId: string,
    expectedVersion: number,
    build: (event: ForecastEvent) => ForecastEventWrite,
  ): Promise<ForecastEvent | null> {
    return this.getRepository().saveAtomically(
      id,
      ownerId,
      expectedVersion,
      build,
    );
  }

  private getRepository(): PrismaForecastEventRepository {
    this.repository ??= new PrismaForecastEventRepository(this.prisma.get());
    return this.repository;
  }
}

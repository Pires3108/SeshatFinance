import type {
  IdempotencyRequest,
  RecurrenceProjectionReader,
  RecurrenceRuleRepository,
  RecurrenceRuleWrite,
} from '@seshat/application';
import type {
  ForecastWindow,
  RecurrenceRule,
  RecurrenceRuleLifecycle,
} from '@seshat/domain';
import { PrismaRecurrenceRuleRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyRecurrenceRuleRepository
  implements RecurrenceRuleRepository, RecurrenceProjectionReader
{
  private repository: PrismaRecurrenceRuleRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return this.getRepository().findIdempotentResponse(request);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<RecurrenceRule | null> {
    return this.getRepository().findByIdForOwner(id, ownerId);
  }

  public listForOwner(
    ownerId: string,
    lifecycle?: RecurrenceRuleLifecycle,
  ): Promise<readonly RecurrenceRule[]> {
    return this.getRepository().listForOwner(ownerId, lifecycle);
  }

  public listForProjection(
    ownerId: string,
    window: ForecastWindow,
  ): Promise<readonly RecurrenceRule[]> {
    return this.getRepository().listForProjection(ownerId, window);
  }

  public insertAtomically(
    request: IdempotencyRequest,
    write: RecurrenceRuleWrite,
    serialize: (rule: RecurrenceRule) => string,
  ): Promise<string> {
    return this.getRepository().insertAtomically(request, write, serialize);
  }

  public saveAtomically(
    id: string,
    ownerId: string,
    expectedVersion: number,
    build: (rule: RecurrenceRule) => RecurrenceRuleWrite,
  ): Promise<RecurrenceRule | null> {
    return this.getRepository().saveAtomically(
      id,
      ownerId,
      expectedVersion,
      build,
    );
  }

  private getRepository(): PrismaRecurrenceRuleRepository {
    this.repository ??= new PrismaRecurrenceRuleRepository(this.prisma.get());
    return this.repository;
  }
}

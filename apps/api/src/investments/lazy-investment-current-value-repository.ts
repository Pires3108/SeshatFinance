import type {
  IdempotencyRequest,
  InvestmentCurrentValueRepository,
  InvestmentCurrentValueWrite,
} from '@seshat/application';
import type { InvestmentCurrentValue } from '@seshat/domain';
import { PrismaInvestmentCurrentValueRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyInvestmentCurrentValueRepository implements InvestmentCurrentValueRepository {
  private repository: PrismaInvestmentCurrentValueRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return this.getRepository().findIdempotentResponse(request);
  }

  public findForInvestment(
    investmentId: string,
    ownerId: string,
  ): Promise<InvestmentCurrentValue | null> {
    return this.getRepository().findForInvestment(investmentId, ownerId);
  }

  public listForOwner(
    ownerId: string,
  ): Promise<readonly InvestmentCurrentValue[]> {
    return this.getRepository().listForOwner(ownerId, this.prisma.readSnapshot);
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
    return this.getRepository().saveAtomically(
      request,
      investmentId,
      expectedVersion,
      build,
      serialize,
    );
  }

  private getRepository(): PrismaInvestmentCurrentValueRepository {
    this.repository ??= new PrismaInvestmentCurrentValueRepository(
      this.prisma.get(),
    );
    return this.repository;
  }
}

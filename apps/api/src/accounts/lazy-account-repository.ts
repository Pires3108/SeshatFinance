import type { AccountRepository } from '@seshat/application';
import type { Account, FinancialAuditEvent } from '@seshat/domain';
import { PrismaAccountRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyAccountRepository implements AccountRepository {
  private repository: PrismaAccountRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public insert(
    account: Account,
    auditEvent: FinancialAuditEvent,
  ): Promise<void> {
    return this.getRepository().insert(account, auditEvent);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<Account | null> {
    return this.getRepository().findByIdForOwner(
      id,
      ownerId,
      this.prisma.readSnapshot,
    );
  }

  public listForOwner(
    ownerId: string,
    lifecycle?: Account['lifecycle'],
  ): Promise<readonly Account[]> {
    return this.getRepository().listForOwner(ownerId, lifecycle);
  }

  public listForOwnedBalanceSummary(
    ownerId: string,
  ): Promise<readonly Account[]> {
    return this.getRepository().listForOwnedBalanceSummary(
      ownerId,
      this.prisma.readSnapshot,
    );
  }

  public save(
    account: Account,
    expectedVersion: number,
    auditEvent: FinancialAuditEvent,
  ): Promise<boolean> {
    return this.getRepository().save(account, expectedVersion, auditEvent);
  }

  private getRepository(): PrismaAccountRepository {
    this.repository ??= new PrismaAccountRepository(this.prisma.get());
    return this.repository;
  }
}

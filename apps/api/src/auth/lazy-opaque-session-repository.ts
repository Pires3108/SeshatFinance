import type { OpaqueSessionRepository } from '@seshat/application';
import { PrismaOpaqueSessionRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyOpaqueSessionRepository implements OpaqueSessionRepository {
  public constructor(private readonly prisma: LazyPrismaClient) {}

  private get repository(): PrismaOpaqueSessionRepository {
    return new PrismaOpaqueSessionRepository(this.prisma.get());
  }

  public ready(): Promise<void> {
    return this.repository.ready();
  }

  public create(
    ...args: Parameters<OpaqueSessionRepository['create']>
  ): Promise<void> {
    return this.repository.create(...args);
  }

  public findByTokenHash(
    tokenHash: string,
  ): ReturnType<OpaqueSessionRepository['findByTokenHash']> {
    return this.repository.findByTokenHash(tokenHash);
  }

  public touchIfActive(id: string, seenAt: Date): Promise<boolean> {
    return this.repository.touchIfActive(id, seenAt);
  }

  public listActiveForUser(
    userId: string,
    at: Date,
  ): ReturnType<OpaqueSessionRepository['listActiveForUser']> {
    return this.repository.listActiveForUser(userId, at);
  }

  public revokeCurrent(
    ...args: Parameters<OpaqueSessionRepository['revokeCurrent']>
  ): Promise<void> {
    return this.repository.revokeCurrent(...args);
  }

  public revokeOwned(
    ...args: Parameters<OpaqueSessionRepository['revokeOwned']>
  ): Promise<boolean> {
    return this.repository.revokeOwned(...args);
  }

  public revokeOthers(
    ...args: Parameters<OpaqueSessionRepository['revokeOthers']>
  ): Promise<void> {
    return this.repository.revokeOthers(...args);
  }

  public revokeAll(
    ...args: Parameters<OpaqueSessionRepository['revokeAll']>
  ): Promise<void> {
    return this.repository.revokeAll(...args);
  }
}

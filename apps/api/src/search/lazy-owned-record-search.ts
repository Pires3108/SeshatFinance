import type {
  OwnedRecordSearchOptions,
  OwnedRecordSearchReader,
  OwnedRecordSummary,
  SearchRateLimiter,
  SearchRecordType,
} from '@seshat/application';
import {
  PrismaAccountSearchReader,
  PrismaCounterpartySearchReader,
  PrismaGoalSearchReader,
  PrismaInvestmentSearchReader,
  PrismaSearchRateLimiter,
  PrismaTransactionSearchReader,
} from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

type ReaderFactory = (
  client: ReturnType<LazyPrismaClient['get']>,
) => OwnedRecordSearchReader;

class LazyReader implements OwnedRecordSearchReader {
  private reader: OwnedRecordSearchReader | undefined;

  public constructor(
    public readonly type: SearchRecordType,
    private readonly prisma: LazyPrismaClient,
    private readonly factory: ReaderFactory,
  ) {}

  public search(
    ownerId: string,
    folded: string,
    options: OwnedRecordSearchOptions,
  ): Promise<readonly OwnedRecordSummary[]> {
    this.reader ??= this.factory(this.prisma.get());
    return this.reader.search(ownerId, folded, options);
  }
}

/** One search reader per module, each over its own tables (ADR-048). */
@Injectable()
export class OwnedRecordSearchReaders {
  public readonly all: readonly OwnedRecordSearchReader[];

  public constructor(prisma: LazyPrismaClient) {
    this.all = [
      new LazyReader(
        'account',
        prisma,
        (client) => new PrismaAccountSearchReader(client),
      ),
      new LazyReader(
        'transaction',
        prisma,
        (client) => new PrismaTransactionSearchReader(client),
      ),
      new LazyReader(
        'counterparty',
        prisma,
        (client) => new PrismaCounterpartySearchReader(client),
      ),
      new LazyReader(
        'goal',
        prisma,
        (client) => new PrismaGoalSearchReader(client),
      ),
      new LazyReader(
        'investment',
        prisma,
        (client) => new PrismaInvestmentSearchReader(client),
      ),
    ];
  }
}

@Injectable()
export class LazySearchRateLimiter implements SearchRateLimiter {
  private limiter: PrismaSearchRateLimiter | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public allowAndRecord(ownerId: string, now: Date): Promise<boolean> {
    this.limiter ??= new PrismaSearchRateLimiter(this.prisma.get());
    return this.limiter.allowAndRecord(ownerId, now);
  }
}

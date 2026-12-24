import type {
  IdempotencyRequest,
  ImportReversalInspection,
  ImportReversalRepository,
  ImportReversalWrite,
} from '@seshat/application';
import type { ImportBatch } from '@seshat/domain';
import { PrismaImportReversalRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyImportReversalRepository implements ImportReversalRepository {
  private repository: PrismaImportReversalRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public inspect(batch: ImportBatch): Promise<ImportReversalInspection> {
    return this.getRepository().inspect(batch);
  }

  public reverseAtomically(
    request: IdempotencyRequest,
    write: ImportReversalWrite,
    serialize: Parameters<ImportReversalRepository['reverseAtomically']>[2],
  ): Promise<string> {
    return this.getRepository().reverseAtomically(request, write, serialize);
  }

  private getRepository(): PrismaImportReversalRepository {
    this.repository ??= new PrismaImportReversalRepository(this.prisma.get());
    return this.repository;
  }
}

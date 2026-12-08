import type {
  IdempotencyRequest,
  ImportBatchRepository,
  ImportStagedRowPage,
  StagedRowRecord,
} from '@seshat/application';
import type { ImportBatch } from '@seshat/domain';
import { PrismaImportBatchRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyImportBatchRepository implements ImportBatchRepository {
  private repository: PrismaImportBatchRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return this.getRepository().findIdempotentResponse(request);
  }

  public stageAtomically(
    request: IdempotencyRequest,
    batch: ImportBatch,
    rows: readonly StagedRowRecord[],
    serialize: (batch: ImportBatch) => string,
  ): Promise<string> {
    return this.getRepository().stageAtomically(
      request,
      batch,
      rows,
      serialize,
    );
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportBatch | null> {
    return this.getRepository().findByIdForOwner(id, ownerId);
  }

  public listForOwner(
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<
    Readonly<{ batches: readonly ImportBatch[]; totalCount: number }>
  > {
    return this.getRepository().listForOwner(ownerId, page);
  }

  public listRowsForOwner(
    batchId: string,
    ownerId: string,
    page: Readonly<{ offset: number; limit: number }>,
  ): Promise<ImportStagedRowPage> {
    return this.getRepository().listRowsForOwner(batchId, ownerId, page);
  }

  public saveDiscarded(
    batch: ImportBatch,
    expectedVersion: number,
  ): Promise<boolean> {
    return this.getRepository().saveDiscarded(batch, expectedVersion);
  }

  public findStale(
    cutoff: Date,
    limit: number,
  ): Promise<readonly ImportBatch[]> {
    return this.getRepository().findStale(cutoff, limit);
  }

  private getRepository(): PrismaImportBatchRepository {
    this.repository ??= new PrismaImportBatchRepository(this.prisma.get());
    return this.repository;
  }
}

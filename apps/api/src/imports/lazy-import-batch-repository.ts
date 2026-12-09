import type {
  IdempotencyRequest,
  ImportBatchRepository,
  ImportConfirmationWrite,
  ImportDuplicateRevision,
  ImportStagedRowPage,
  ImportStagingCounts,
  StagedRowRecord,
} from '@seshat/application';
import type {
  DuplicateProbeRow,
  DuplicateTransactionRecord,
  ImportBatch,
} from '@seshat/domain';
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

  public findRowForOwner(
    batchId: string,
    rowId: string,
    ownerId: string,
  ): Promise<StagedRowRecord | null> {
    return this.getRepository().findRowForOwner(batchId, rowId, ownerId);
  }

  public listAllRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<readonly StagedRowRecord[]> {
    return this.getRepository().listAllRowsForOwner(batchId, ownerId);
  }

  public saveReviewedRow(
    batch: ImportBatch,
    expectedVersion: number,
    row: StagedRowRecord,
    duplicates: readonly ImportDuplicateRevision[] = [],
  ): Promise<boolean> {
    return this.getRepository().saveReviewedRow(
      batch,
      expectedVersion,
      row,
      duplicates,
    );
  }

  public saveDuplicateRevisions(
    batch: ImportBatch,
    expectedVersion: number,
    revisions: readonly ImportDuplicateRevision[],
  ): Promise<boolean> {
    return this.getRepository().saveDuplicateRevisions(
      batch,
      expectedVersion,
      revisions,
    );
  }

  public findDuplicateCandidates(
    ownerId: string,
    accountId: string,
    rows: readonly DuplicateProbeRow[],
  ): Promise<readonly DuplicateTransactionRecord[]> {
    return this.getRepository().findDuplicateCandidates(
      ownerId,
      accountId,
      rows,
    );
  }

  public summarizeRowsForOwner(
    batchId: string,
    ownerId: string,
  ): Promise<ImportStagingCounts> {
    return this.getRepository().summarizeRowsForOwner(batchId, ownerId);
  }

  public confirmImportAtomically(
    request: IdempotencyRequest,
    write: ImportConfirmationWrite,
    serialize: () => string,
  ): Promise<string> {
    return this.getRepository().confirmImportAtomically(
      request,
      write,
      serialize,
    );
  }

  private getRepository(): PrismaImportBatchRepository {
    this.repository ??= new PrismaImportBatchRepository(this.prisma.get());
    return this.repository;
  }
}

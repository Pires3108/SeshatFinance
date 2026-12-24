import {
  exportFailureCodes,
  exportFormats,
  ExportLimitError,
  exportStatuses,
  type ClosedExports,
  type ExportAuditEvent,
  type ExportFailureCode,
  type ExportFileReference,
  type ExportGenerationRepository,
  type ExportLimits,
  type ExportMaintenanceRepository,
  type ExportRequestRepository,
  type ExportSelectionInput,
  type IdempotencyRequest,
  type NewJob,
  type StoredExport,
} from '@seshat/application';

import { appendExportSecurityEvent } from '../auth/append-export-security-event.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';
import { enqueueBackgroundJob } from '../jobs/enqueue-background-job.js';

type PersistedExport = Prisma.ExportRequestGetPayload<object>;

const activeStatuses = ['queued', 'running'];

/** State of the exports (US-085, ADR-062); the content is in another table. */
export class PrismaExportRequestRepository
  implements
    ExportRequestRepository,
    ExportGenerationRepository,
    ExportMaintenanceRepository
{
  public constructor(private readonly client: PrismaClient) {}

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return findActiveIdempotentResponse(this.client, request);
  }

  public createAtomically(
    request: IdempotencyRequest,
    created: StoredExport,
    job: NewJob,
    event: ExportAuditEvent,
    limits: ExportLimits,
    response: string,
  ): Promise<string> {
    return this.client.$transaction(async (client) => {
      const replayed = await claimIdempotencyKey(client, request);
      if (replayed !== null) return replayed;
      // One request at a time, so concurrent ones cannot pass a limit together.
      await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('export.request', 62))`;
      await assertLimits(client, created, limits);
      await client.exportRequest.create({
        data: {
          deadlineAt: created.deadlineAt,
          format: created.format,
          id: created.id,
          ownerId: created.ownerId,
          recordsWritten: 0,
          requestedAt: created.requestedAt,
          selection: created.selection as Prisma.InputJsonObject,
          status: created.status,
        },
      });
      await appendExportSecurityEvent(client, event);
      await enqueueBackgroundJob(client, job);
      await storeIdempotentResponse(client, request, response);
      return response;
    });
  }

  public async findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<StoredExport | null> {
    const row = await this.client.exportRequest.findFirst({
      where: { id, ownerId },
    });
    return row === null ? null : restore(row);
  }

  public async listForOwner(
    ownerId: string,
    limit: number,
  ): Promise<readonly StoredExport[]> {
    const rows = await this.client.exportRequest.findMany({
      orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      where: { ownerId },
    });
    return rows.map(restore);
  }

  public recordAccess(event: ExportAuditEvent): Promise<void> {
    return appendExportSecurityEvent(this.client, event);
  }

  public deleteForOwner(event: ExportAuditEvent): Promise<boolean> {
    return this.client.$transaction(async (client) => {
      const [deleted] = await client.$queryRaw<
        readonly { fileId: string | null }[]
      >`
        DELETE FROM export_requests
        WHERE id = ${event.exportId}::uuid AND owner_id = ${event.ownerId}::uuid
        RETURNING file_id AS "fileId"
      `;
      if (deleted === undefined) return false;
      const { fileId } = deleted;
      // A part being written now is deleted by its attempt or by the cleanup.
      if (fileId !== null)
        await client.exportFileChunk.deleteMany({ where: { fileId } });
      await appendExportSecurityEvent(client, event);
      return true;
    });
  }

  public begin(
    { exportId, fileId, ownerId }: ExportFileReference,
    startedAt: Date,
  ): ReturnType<ExportGenerationRepository['begin']> {
    return this.client.$transaction(async (client) => {
      const [locked] = await client.$queryRaw<
        readonly { previous: string | null }[]
      >`
        SELECT file_id AS previous FROM export_requests
        WHERE id = ${exportId}::uuid
          AND owner_id = ${ownerId}::uuid
          AND status IN ('queued', 'running')
          AND deadline_at > ${startedAt}::timestamptz
        FOR UPDATE
      `;
      if (locked === undefined) return null;
      const row = await client.exportRequest.update({
        data: {
          fileId,
          recordsTotal: null,
          recordsWritten: 0,
          status: 'running',
        },
        where: { id: exportId },
      });
      return { export: restore(row), previousFileId: locked.previous };
    });
  }

  public async reportProgress(
    file: ExportFileReference,
    progress: Readonly<{ recordsTotal: number; recordsWritten: number }>,
  ): Promise<boolean> {
    return this.updateAttempt(file, progress);
  }

  public async publish(
    file: ExportFileReference,
    result: Parameters<ExportGenerationRepository['publish']>[1],
  ): Promise<boolean> {
    return this.updateAttempt(
      file,
      {
        completedAt: result.completedAt,
        expiresAt: result.expiresAt,
        recordsTotal: result.records,
        recordsWritten: result.records,
        sizeBytes: result.sizeBytes,
        status: 'done',
      },
      { deadlineAt: { gt: result.completedAt } },
    );
  }

  public async release(
    file: ExportFileReference,
    failureCode: ExportFailureCode | null,
    at: Date,
  ): Promise<boolean> {
    return this.updateAttempt(
      file,
      failureCode === null
        ? {
            fileId: null,
            recordsTotal: null,
            recordsWritten: 0,
            status: 'queued',
          }
        : { completedAt: at, failureCode, fileId: null, status: 'failed' },
    );
  }

  public async closeOverdue(now: Date): Promise<ClosedExports> {
    const [closed] = await this.client.$queryRaw<readonly ClosedExports[]>`
      WITH expired AS (
        UPDATE export_requests SET status = 'expired', file_id = NULL
        WHERE status = 'done' AND expires_at <= ${now}::timestamptz
        RETURNING expires_at
      ), abandoned AS (
        UPDATE export_requests SET
          status = 'failed',
          failure_code = 'timed_out',
          file_id = NULL,
          completed_at = deadline_at
        WHERE status IN ('queued', 'running')
          AND deadline_at <= ${now}::timestamptz
        RETURNING 1
      )
      SELECT
        (SELECT count(*) FROM expired)::int AS expired,
        (SELECT count(*) FROM abandoned)::int AS abandoned,
        COALESCE((
          SELECT extract(epoch FROM ${now}::timestamptz - min(expires_at)) * 1000
          FROM expired
        ), 0)::float8 AS "longestDelayMs"
    `;
    return closed ?? { abandoned: 0, expired: 0, longestDelayMs: 0 };
  }

  public async deleteFinished(requestedBefore: Date): Promise<number> {
    const { count } = await this.client.exportRequest.deleteMany({
      where: {
        requestedAt: { lt: requestedBefore },
        status: { in: ['expired', 'failed'] },
      },
    });
    return count;
  }

  /** Changes nothing unless this file is still the current attempt. */
  private async updateAttempt(
    { exportId, fileId, ownerId }: ExportFileReference,
    data: Prisma.ExportRequestUpdateManyMutationInput,
    where: Prisma.ExportRequestWhereInput = {},
  ): Promise<boolean> {
    const { count } = await this.client.exportRequest.updateMany({
      data,
      where: { ...where, fileId, id: exportId, ownerId, status: 'running' },
    });
    return count === 1;
  }
}

async function assertLimits(
  client: Prisma.TransactionClient,
  { ownerId, requestedAt }: StoredExport,
  limits: ExportLimits,
): Promise<void> {
  const active = {
    deadlineAt: { gt: requestedAt },
    status: { in: activeStatuses },
  };
  if (
    (await client.exportRequest.count({ where: { ...active, ownerId } })) >=
    limits.activePerOwner
  )
    throw new ExportLimitError('active');
  // A crash of the database empties the unlogged parts: lost files do not count.
  const [available] = await client.$queryRaw<readonly { files: number }[]>`
    SELECT count(*)::int AS files
    FROM export_requests request
    WHERE request.owner_id = ${ownerId}::uuid
      AND request.status = 'done'
      AND request.expires_at > ${requestedAt}::timestamptz
      AND EXISTS (
        SELECT 1 FROM export_file_chunks part
        WHERE part.file_id = request.file_id AND part.position = 0
      )
  `;
  if ((available?.files ?? 0) >= limits.filesPerOwner)
    throw new ExportLimitError('files');
  if (
    (await client.exportRequest.count({ where: active })) >=
    limits.activeOverall
  )
    throw new ExportLimitError('system');
}

function restore(row: PersistedExport): StoredExport {
  return {
    completedAt: row.completedAt,
    deadlineAt: row.deadlineAt,
    expiresAt: row.expiresAt,
    failureCode:
      row.failureCode === null
        ? null
        : known(exportFailureCodes, row.failureCode),
    fileId: row.fileId,
    format: known(exportFormats, row.format),
    id: row.id,
    ownerId: row.ownerId,
    recordsTotal: row.recordsTotal,
    recordsWritten: row.recordsWritten,
    requestedAt: row.requestedAt,
    selection: row.selection as ExportSelectionInput,
    sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
    status: known(exportStatuses, row.status),
  };
}

function known<const Value extends string>(
  values: readonly Value[],
  value: string,
): Value {
  const found = values.find((item) => item === value);
  if (found === undefined) throw new Error('Unknown stored export code.');
  return found;
}

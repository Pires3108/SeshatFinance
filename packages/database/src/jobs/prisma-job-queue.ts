import type {
  ClaimedJob,
  Clock,
  DeadJob,
  EnqueuedJob,
  JobAdministration,
  JobConsumer,
  JobLease,
  JobProducer,
  JobQueueSummary,
  JobRequeueResult,
  NewJob,
  RecoveredJob,
} from '@seshat/application';

import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { enqueueBackgroundJob } from './enqueue-background-job.js';

const recoveryBatchSize = 100;

/**
 * PostgreSQL queue (ADR-053). Every state change is one conditional
 * statement: its row count tells whether the caller still held the job.
 */
export class PrismaJobQueue
  implements JobProducer, JobConsumer, JobAdministration
{
  public constructor(
    private readonly client: PrismaClient | Prisma.TransactionClient,
    /** Replaces the database clock for leases and retries, for tests. */
    private readonly clock?: Clock,
  ) {}

  /**
   * One clock for every worker process. `statement_timestamp()` is stable
   * within a statement, so the indexes on the instants remain usable.
   */
  private now(): Prisma.Sql {
    return this.clock === undefined
      ? Prisma.sql`statement_timestamp()`
      : Prisma.sql`${this.clock.now()}::timestamptz`;
  }

  public async enqueue(job: NewJob): Promise<EnqueuedJob> {
    return enqueueBackgroundJob(this.client, job);
  }

  public async recoverExpired(): Promise<readonly RecoveredJob[]> {
    const now = this.now();
    return this.client.$queryRaw<readonly RecoveredJob[]>`
      UPDATE background_jobs SET
        status = CASE
          WHEN attempts >= max_attempts OR expires_at <= ${now}
          THEN 'dead' ELSE 'pending'
        END,
        finished_at = CASE
          WHEN attempts >= max_attempts OR expires_at <= ${now}
          THEN ${now}
        END,
        available_at = ${now},
        lease_token = NULL,
        lease_expires_at = NULL,
        last_error_code = CASE
          WHEN expires_at <= ${now} THEN 'deadline_exceeded'
          ELSE 'lease_expired'
        END,
        updated_at = ${now}
      WHERE id IN (
        SELECT id FROM background_jobs
        WHERE (status = 'running' AND lease_expires_at <= ${now})
          OR (status = 'pending' AND expires_at <= ${now})
        LIMIT ${recoveryBatchSize}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING kind, attempts AS attempt, status = 'dead' AS dead,
        last_error_code AS "errorCode"
    `;
  }

  public async claimNext(
    claim: Parameters<JobConsumer['claimNext']>[0],
  ): Promise<ClaimedJob | null> {
    if (claim.kinds.length === 0) return null;
    const now = this.now();
    const rows = await this.client.$queryRaw<readonly ClaimedJob[]>`
      UPDATE background_jobs SET
        status = 'running',
        attempts = attempts + 1,
        lease_token = ${claim.leaseToken}::uuid,
        lease_expires_at = ${now} + ${claim.leaseMs}::double precision * interval '1 millisecond',
        updated_at = ${now}
      WHERE id = (
        SELECT id FROM background_jobs
        WHERE status = 'pending'
          AND available_at <= ${now}
          AND (expires_at IS NULL OR expires_at > ${now})
          AND kind = ANY(${[...claim.kinds]}::text[])
        ORDER BY available_at, created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        id AS "jobId", lease_token AS "leaseToken", kind,
        owner_id AS "ownerId", payload, correlation_id AS "correlationId",
        attempts AS attempt, max_attempts AS "maxAttempts",
        expires_at AS "expiresAt"
    `;
    return rows[0] ?? null;
  }

  public async renew(lease: JobLease, leaseMs: number): Promise<boolean> {
    const now = this.now();
    const updated = await this.client.$executeRaw`
      UPDATE background_jobs SET
        lease_expires_at = ${now} + ${leaseMs}::double precision * interval '1 millisecond',
        updated_at = ${now}
      WHERE id = ${lease.jobId}::uuid
        AND lease_token = ${lease.leaseToken}::uuid
        AND lease_expires_at > ${now}
    `;
    return updated === 1;
  }

  public async complete(lease: JobLease): Promise<boolean> {
    const now = this.now();
    const updated = await this.client.$executeRaw`
      UPDATE background_jobs SET
        status = 'succeeded',
        lease_token = NULL,
        lease_expires_at = NULL,
        finished_at = ${now},
        updated_at = ${now}
      WHERE id = ${lease.jobId}::uuid
        AND lease_token = ${lease.leaseToken}::uuid
        AND lease_expires_at > ${now}
    `;
    return updated === 1;
  }

  public async retryLater(
    lease: JobLease,
    failure: Readonly<{ errorCode: string; delayMs: number }>,
  ): Promise<boolean> {
    const now = this.now();
    const updated = await this.client.$executeRaw`
      UPDATE background_jobs SET
        status = 'pending',
        lease_token = NULL,
        lease_expires_at = NULL,
        available_at = ${now} + ${failure.delayMs}::double precision * interval '1 millisecond',
        last_error_code = ${failure.errorCode},
        updated_at = ${now}
      WHERE id = ${lease.jobId}::uuid
        AND lease_token = ${lease.leaseToken}::uuid
        AND lease_expires_at > ${now}
    `;
    return updated === 1;
  }

  public async bury(lease: JobLease, errorCode: string): Promise<boolean> {
    const now = this.now();
    const updated = await this.client.$executeRaw`
      UPDATE background_jobs SET
        status = 'dead',
        lease_token = NULL,
        lease_expires_at = NULL,
        finished_at = ${now},
        last_error_code = ${errorCode},
        updated_at = ${now}
      WHERE id = ${lease.jobId}::uuid
        AND lease_token = ${lease.leaseToken}::uuid
        AND lease_expires_at > ${now}
    `;
    return updated === 1;
  }

  public async release(lease: JobLease): Promise<boolean> {
    const now = this.now();
    const updated = await this.client.$executeRaw`
      UPDATE background_jobs SET
        status = 'pending',
        attempts = attempts - 1,
        lease_token = NULL,
        lease_expires_at = NULL,
        available_at = ${now},
        updated_at = ${now}
      WHERE id = ${lease.jobId}::uuid
        AND lease_token = ${lease.leaseToken}::uuid
        AND lease_expires_at > ${now}
    `;
    return updated === 1;
  }

  public async listDeadForOwner(
    ownerId: string,
    limit: number,
  ): Promise<readonly DeadJob[]> {
    return this.client.$queryRaw<readonly DeadJob[]>`
      SELECT id, kind, attempts, last_error_code AS "errorCode",
        requeue_count AS "requeueCount", created_at AS "createdAt",
        finished_at AS "deadAt"
      FROM background_jobs
      WHERE owner_id = ${ownerId}::uuid AND status = 'dead'
      ORDER BY finished_at DESC, id
      LIMIT ${limit}
    `;
  }

  public async requeueDeadForOwner(
    jobId: string,
    ownerId: string,
    now: Date,
  ): Promise<JobRequeueResult> {
    const updated = await this.client.$executeRaw`
      UPDATE background_jobs SET
        status = 'pending',
        attempts = 0,
        available_at = ${now}::timestamptz,
        finished_at = NULL,
        requeue_count = requeue_count + 1,
        requeued_at = ${now}::timestamptz,
        updated_at = ${now}::timestamptz
      WHERE id = ${jobId}::uuid
        AND owner_id = ${ownerId}::uuid
        AND status = 'dead'
        AND (expires_at IS NULL OR expires_at > ${now}::timestamptz)
    `;
    if (updated === 1) return 'requeued';
    const job = await this.client.backgroundJob.findFirst({
      where: { id: jobId, ownerId },
      select: { status: true },
    });
    if (job === null) return 'not_found';
    return job.status === 'dead' ? 'expired' : 'not_dead';
  }

  public async summarize(now: Date): Promise<readonly JobQueueSummary[]> {
    return this.client.$queryRaw<readonly JobQueueSummary[]>`
      SELECT kind,
        (count(*) FILTER (WHERE status = 'pending'))::int AS pending,
        (count(*) FILTER (WHERE status = 'running'))::int AS running,
        (count(*) FILTER (WHERE status = 'dead'))::int AS dead,
        min(available_at) FILTER (
          WHERE status = 'pending' AND available_at <= ${now}::timestamptz
        ) AS "oldestDueAt"
      FROM background_jobs
      WHERE status <> 'succeeded'
      GROUP BY kind
      ORDER BY kind
    `;
  }

  public async purgeFinished(
    cutoff: Readonly<{ succeededBefore: Date; deadBefore: Date }>,
    limit: number,
  ): Promise<number> {
    return this.client.$executeRaw`
      DELETE FROM background_jobs
      WHERE id IN (
        SELECT id FROM background_jobs
        WHERE (status = 'succeeded' AND finished_at < ${cutoff.succeededBefore}::timestamptz)
          OR (status = 'dead' AND finished_at < ${cutoff.deadBefore}::timestamptz)
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
    `;
  }
}

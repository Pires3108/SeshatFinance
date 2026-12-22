import {
  JobDedupeConflictError,
  type EnqueuedJob,
  type NewJob,
} from '@seshat/application';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

const maximumLookups = 3;

/**
 * Stores a job with the given client. Called with the transaction client of
 * a business write, the job commits or rolls back with it (transactional
 * outbox, ADR-053). A concurrent enqueue of the same key waits for the first
 * transaction to finish.
 */
export async function enqueueBackgroundJob(
  client: PrismaClient | Prisma.TransactionClient,
  job: NewJob,
): Promise<EnqueuedJob> {
  const payload = JSON.stringify(job.payload);
  // Retention may delete the existing job between the two statements.
  for (let lookup = 0; lookup < maximumLookups; lookup += 1) {
    const inserted = await client.$executeRaw`
      INSERT INTO background_jobs (
        id, kind, owner_id, payload, dedupe_key, correlation_id, status,
        attempts, max_attempts, available_at, expires_at, created_at, updated_at
      ) VALUES (
        ${job.id}::uuid, ${job.kind}, ${job.ownerId}::uuid, ${payload}::jsonb,
        ${job.dedupeKey}, ${job.correlationId}::uuid, 'pending', 0,
        ${job.maxAttempts}, ${job.availableAt}::timestamptz,
        ${job.expiresAt}::timestamptz, ${job.createdAt}::timestamptz,
        ${job.createdAt}::timestamptz
      )
      ON CONFLICT (kind, dedupe_key) DO NOTHING
    `;
    if (inserted === 1) return { jobId: job.id, created: true };
    const [existing] = await client.$queryRaw<
      readonly { id: string; same: boolean }[]
    >`
      SELECT id, (
        payload = ${payload}::jsonb
        AND owner_id IS NOT DISTINCT FROM ${job.ownerId}::uuid
      ) AS same
      FROM background_jobs
      WHERE kind = ${job.kind} AND dedupe_key = ${job.dedupeKey}
    `;
    if (existing !== undefined) {
      if (!existing.same) throw new JobDedupeConflictError();
      return { jobId: existing.id, created: false };
    }
  }
  throw new Error('The job could not be enqueued.');
}

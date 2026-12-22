import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { defineJob, JobFactory, jobIdentifier } from '@seshat/application';
import { createPrismaClient, PrismaJobQueue } from '@seshat/database';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { WorkerJobRunner } from '../src/job-runner.js';
import {
  JobHandlerRegistry,
  type JobHandler,
} from '../src/jobs/job-handler-registry.js';
import { JobWorker, type JobWorkerEvent } from '../src/jobs/job-worker.js';

const leaseMs = 1_500;
const fields = { recordId: jobIdentifier() };
const synthetic = defineJob({ kind: 'synthetic.run', fields });

/** Real workers, timers and database clock (ADR-053). */
describe('JobWorker with PostgreSQL', () => {
  let database: PostgresTestDatabase | undefined;
  let client: ReturnType<typeof createPrismaClient> | undefined;
  const identifiers = { generate: (): string => randomUUID() };
  const factory = new JobFactory({ now: (): Date => new Date() }, identifiers);

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    client = createPrismaClient(database.connectionString);
    const migration = await readFile(
      new URL(
        '../../../packages/database/prisma/migrations/20261222155000_create_background_jobs/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    for (const statement of migration.split(/;\s*$/mu)) {
      if (statement.trim() !== '') await client.$executeRawUnsafe(statement);
    }
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await database?.stop();
  });

  function prisma(): ReturnType<typeof createPrismaClient> {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  /** `skewMs` shifts the process clock, as on another machine. */
  function worker(
    handler: JobHandler<typeof fields>,
    events: JobWorkerEvent[],
    skewMs = 0,
  ): JobWorker {
    return new JobWorker(
      new PrismaJobQueue(prisma()),
      new JobHandlerRegistry().register(synthetic, handler),
      { now: (): Date => new Date(Date.now() + skewMs) },
      identifiers,
      new WorkerJobRunner((): void => undefined),
      (event): void => {
        events.push(event);
      },
      (): void => {
        throw new Error('The handler was expected to settle.');
      },
      {
        pollIntervalMs: 50,
        leaseMs,
        settleRetryMs: 50,
        drainMs: 10_000,
        stopLimitMs: 20_000,
        hardLimitMs: 10_000,
      },
    );
  }

  async function enqueue(): Promise<string> {
    const recordId = randomUUID();
    const { jobId } = await new PrismaJobQueue(prisma()).enqueue(
      factory.create(synthetic, {
        payload: { recordId },
        ownerId: null,
        dedupe: ['record', recordId],
      }),
    );
    return jobId;
  }

  async function succeeded(id: string): Promise<{ attempts: number }> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const job = await prisma().backgroundJob.findUniqueOrThrow({
        where: { id },
      });
      if (job.status === 'succeeded') return job;
      await delay(50);
    }
    throw new Error('The job did not succeed in time.');
  }

  it('renews past the first lease while another worker with a skewed clock polls', async () => {
    const events: JobWorkerEvent[] = [];
    const runs: number[] = [];
    const handler: JobHandler<typeof fields> = async ({ attempt }) => {
      runs.push(attempt);
      await delay(3 * leaseMs);
    };
    const workers = [
      worker(handler, events),
      worker(handler, events, 60 * 60 * 1000),
    ];
    const jobId = await enqueue();
    workers.forEach((current): void => {
      current.start();
    });
    try {
      await expect(succeeded(jobId)).resolves.toMatchObject({ attempts: 1 });
    } finally {
      await Promise.all(workers.map((current) => current.stop()));
    }
    expect(runs).toEqual([1]);
    expect(events).toEqual([]);
  });

  it('takes over the job of a crashed worker and fences it', async () => {
    const events: JobWorkerEvent[] = [];
    const jobId = await enqueue();
    // Claims and never renews, like a process that was killed.
    const crashed = new PrismaJobQueue(prisma());
    const stale = await crashed.claimNext({
      kinds: [synthetic.kind],
      leaseToken: randomUUID(),
      leaseMs,
    });
    if (stale === null) throw new Error('A job was expected.');
    const attempts: number[] = [];
    const healthy = worker(({ attempt }) => {
      attempts.push(attempt);
      return Promise.resolve();
    }, events);
    healthy.start();
    try {
      await expect(succeeded(jobId)).resolves.toMatchObject({ attempts: 2 });
    } finally {
      await healthy.stop();
    }
    expect(attempts).toEqual([2]);
    expect(events).toEqual([
      {
        action: 'job_lease_expired',
        kind: 'synthetic.run',
        attempt: 1,
        errorCode: 'lease_expired',
      },
    ]);
    await expect(crashed.complete(stale)).resolves.toBe(false);
  });
});

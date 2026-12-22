import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  decideJobFailure,
  defineJob,
  JobDeadlineExceededError,
  JobDedupeConflictError,
  JobFactory,
  jobIdentifier,
  JobNotDeadError,
  JobNotFoundError,
  PurgeFinishedJobsUseCase,
  RequeueOwnedDeadJobUseCase,
  type ClaimedJob,
  type NewJob,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type {
  BackgroundJob,
  PrismaClient,
} from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRunner } from '../prisma/prisma-transaction-runner.js';
import { enqueueBackgroundJob } from './enqueue-background-job.js';
import { PrismaJobQueue } from './prisma-job-queue.js';

const ownerId = '77777777-7777-4777-8777-777777777777';
const otherOwner = '88888888-8888-4888-8888-888888888888';
const start = new Date('2026-12-22T10:00:00.000Z');
const leaseMs = 60_000;
const synthetic = defineJob({
  kind: 'synthetic.run',
  fields: { recordId: jobIdentifier() },
  maxAttempts: 3,
  backoffBaseMs: 30_000,
  backoffMaxMs: 3_600_000,
});

describe('PostgreSQL job queue (ADR-053)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  // A second pool: another worker process, not another call on one connection.
  let otherClient: PrismaClient | undefined;
  let now = start;

  const clock = { now: (): Date => now };
  const factory = new JobFactory(clock, {
    generate: (): string => randomUUID(),
  });

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const migrationClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await migrationClient.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await migrationClient.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    await migrationClient.end();
    client = createPrismaClient(container.getConnectionUri());
    otherClient = createPrismaClient(container.getConnectionUri());
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await otherClient?.$disconnect();
    await stop?.();
  });

  beforeEach(async (): Promise<void> => {
    now = start;
    await prisma().backgroundJob.deleteMany();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  function queues(): readonly [PrismaJobQueue, PrismaJobQueue] {
    if (otherClient === undefined) throw new Error('PostgreSQL unavailable.');
    return [
      new PrismaJobQueue(prisma(), clock),
      new PrismaJobQueue(otherClient, clock),
    ];
  }

  function advance(milliseconds: number): void {
    now = new Date(now.getTime() + milliseconds);
  }

  function newJob(owner: string | null = ownerId): NewJob {
    const recordId = randomUUID();
    return factory.create(synthetic, {
      payload: { recordId },
      ownerId: owner,
      dedupe: ['record', recordId],
    });
  }

  async function claim(
    queue: PrismaJobQueue,
    kinds: readonly string[] = [synthetic.kind],
  ): Promise<ClaimedJob | null> {
    return queue.claimNext({
      kinds,
      leaseToken: randomUUID(),
      leaseMs,
    });
  }

  async function claimed(queue: PrismaJobQueue): Promise<ClaimedJob> {
    const job = await claim(queue);
    if (job === null) throw new Error('A job was expected.');
    return job;
  }

  async function stored(id: string): Promise<BackgroundJob> {
    return prisma().backgroundJob.findUniqueOrThrow({ where: { id } });
  }

  async function killed(owner: string | null = ownerId): Promise<string> {
    const [queue] = queues();
    await queue.enqueue(newJob(owner));
    const job = await claimed(queue);
    expect(await queue.bury(job, 'permanent_failure')).toBe(true);
    return job.jobId;
  }

  it('claims a due job with its content and completes it', async () => {
    const [queue] = queues();
    const job = newJob();
    await expect(queue.enqueue(job)).resolves.toEqual({
      jobId: job.id,
      created: true,
    });
    const running = await claimed(queue);
    expect(running).toMatchObject({
      jobId: job.id,
      kind: 'synthetic.run',
      ownerId,
      payload: job.payload,
      correlationId: job.correlationId,
      attempt: 1,
      maxAttempts: 3,
    });
    await expect(queue.complete(running)).resolves.toBe(true);
    await expect(stored(job.id)).resolves.toMatchObject({
      status: 'succeeded',
      finishedAt: now,
      leaseToken: null,
    });
    await expect(claim(queue)).resolves.toBeNull();
  });

  it('never hands one job to two concurrent workers', async () => {
    const [first, second] = queues();
    const ids = new Set<string>();
    for (let index = 0; index < 20; index += 1) {
      const job = newJob();
      ids.add(job.id);
      await first.enqueue(job);
    }
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        claim(index % 2 === 0 ? first : second),
      ),
    );
    const taken = results.flatMap((job) => (job === null ? [] : [job.jobId]));
    expect(new Set(taken).size).toBe(taken.length);
    // SKIP LOCKED may leave a contended row for the next poll, never repeat it.
    for (let job = await claim(first); job !== null; job = await claim(second))
      taken.push(job.jobId);
    expect(taken).toHaveLength(20);
    expect(new Set(taken)).toEqual(ids);
    await expect(
      prisma().backgroundJob.count({ where: { attempts: 1 } }),
    ).resolves.toBe(20);
  });

  it('skips a job locked by an open claim instead of waiting for it', async () => {
    const [first, second] = queues();
    await first.enqueue(newJob());
    await prisma().$transaction(async (transaction): Promise<void> => {
      await expect(
        claim(new PrismaJobQueue(transaction, clock)),
      ).resolves.not.toBeNull();
      await expect(claim(second)).resolves.toBeNull();
    });
  });

  it('leaves unknown kinds and future jobs in the queue', async () => {
    const [queue] = queues();
    await queue.enqueue({
      ...newJob(),
      availableAt: new Date(now.getTime() + 1),
    });
    await expect(claim(queue)).resolves.toBeNull();
    advance(1);
    await expect(claim(queue, ['another.kind'])).resolves.toBeNull();
    await expect(claim(queue, [])).resolves.toBeNull();
    await expect(claim(queue)).resolves.not.toBeNull();
  });

  it('recovers an expired lease and fences the stale worker', async () => {
    const [crashed, healthy] = queues();
    await crashed.enqueue(newJob());
    const stale = await claimed(crashed);
    advance(leaseMs - 1);
    await expect(healthy.recoverExpired()).resolves.toEqual([]);
    advance(1);
    // Expired but not recovered yet: already too late for the old worker.
    await expect(crashed.complete(stale)).resolves.toBe(false);
    await expect(healthy.recoverExpired()).resolves.toEqual([
      {
        kind: 'synthetic.run',
        attempt: 1,
        dead: false,
        errorCode: 'lease_expired',
      },
    ]);
    const fresh = await claimed(healthy);
    expect(fresh).toMatchObject({ jobId: stale.jobId, attempt: 2 });

    await expect(crashed.renew(stale, leaseMs)).resolves.toBe(false);
    await expect(crashed.complete(stale)).resolves.toBe(false);
    await expect(crashed.bury(stale, 'stale')).resolves.toBe(false);
    await expect(crashed.release(stale)).resolves.toBe(false);
    await expect(
      crashed.retryLater(stale, { errorCode: 'stale', delayMs: 0 }),
    ).resolves.toBe(false);
    await expect(stored(stale.jobId)).resolves.toMatchObject({
      status: 'running',
      leaseToken: fresh.leaseToken,
      lastErrorCode: 'lease_expired',
    });
    await expect(healthy.complete(fresh)).resolves.toBe(true);
  });

  it('keeps a renewed lease beyond its first expiry', async () => {
    const [queue, other] = queues();
    await queue.enqueue(newJob());
    const job = await claimed(queue);
    advance(leaseMs - 1);
    await expect(queue.renew(job, leaseMs)).resolves.toBe(true);
    advance(leaseMs - 1);
    await expect(other.recoverExpired()).resolves.toEqual([]);
    await expect(queue.complete(job)).resolves.toBe(true);
  });

  it('recovers one expired job once under concurrent workers', async () => {
    const [first, second] = queues();
    await first.enqueue(newJob());
    await claimed(first);
    advance(leaseMs);
    const recovered = await Promise.all([
      first.recoverExpired(),
      second.recoverExpired(),
    ]);
    expect(recovered.flat()).toHaveLength(1);
  });

  it('sends a job that keeps crashing its worker to dead', async () => {
    const [queue] = queues();
    await queue.enqueue(newJob());
    let jobId = '';
    for (const dead of [false, false, true]) {
      ({ jobId } = await claimed(queue));
      advance(leaseMs);
      await expect(queue.recoverExpired()).resolves.toMatchObject([{ dead }]);
    }
    await expect(claim(queue)).resolves.toBeNull();
    await expect(stored(jobId)).resolves.toMatchObject({
      status: 'dead',
      attempts: 3,
      lastErrorCode: 'lease_expired',
    });
  });

  it('backs off exponentially and stops at the attempt limit', async () => {
    const [queue] = queues();
    await queue.enqueue(newJob());
    for (const delay of [30_000, 60_000]) {
      const job = await claimed(queue);
      const decision = decideJobFailure(synthetic, job, new Error('x'), now);
      if (decision.outcome !== 'retry') throw new Error('Expected a retry.');
      await expect(queue.retryLater(job, decision)).resolves.toBe(true);
      advance(delay - 1);
      await expect(claim(queue)).resolves.toBeNull();
      advance(1);
    }
    const last = await claimed(queue);
    expect(last.attempt).toBe(3);
    expect(decideJobFailure(synthetic, last, new Error('x'), now)).toEqual({
      outcome: 'dead',
      errorCode: 'unexpected_error',
    });
  });

  it('never runs or requeues a job past its deadline', async () => {
    const [queue] = queues();
    const expiresAt = new Date(now.getTime() + 2 * leaseMs);
    const waiting = { ...newJob(), expiresAt, availableAt: expiresAt };
    const crashing = { ...newJob(), expiresAt };
    await queue.enqueue(waiting);
    await queue.enqueue(crashing);
    advance(2 * leaseMs - 1);
    await expect(claimed(queue)).resolves.toMatchObject({
      jobId: crashing.id,
      expiresAt,
    });
    advance(1);
    await expect(claim(queue)).resolves.toBeNull();
    await expect(queue.recoverExpired()).resolves.toEqual([
      {
        kind: 'synthetic.run',
        attempt: 0,
        dead: true,
        errorCode: 'deadline_exceeded',
      },
    ]);
    advance(leaseMs);
    await expect(queue.recoverExpired()).resolves.toMatchObject([
      { attempt: 1, dead: true, errorCode: 'deadline_exceeded' },
    ]);
    await expect(
      new RequeueOwnedDeadJobUseCase(queue, clock).execute({
        jobId: waiting.id,
        ownerId,
      }),
    ).rejects.toThrow(JobDeadlineExceededError);
  });

  it('gives back an interrupted attempt without counting it', async () => {
    const [queue] = queues();
    await queue.enqueue(newJob());
    await expect(queue.release(await claimed(queue))).resolves.toBe(true);
    await expect(claimed(queue)).resolves.toMatchObject({ attempt: 1 });
  });

  it('exposes dead jobs to their owner and in the summary', async () => {
    const [queue] = queues();
    const jobId = await killed();
    await queue.enqueue(newJob());
    await expect(queue.listDeadForOwner(ownerId, 10)).resolves.toEqual([
      {
        id: jobId,
        kind: 'synthetic.run',
        attempts: 1,
        errorCode: 'permanent_failure',
        requeueCount: 0,
        createdAt: now,
        deadAt: now,
      },
    ]);
    await expect(queue.listDeadForOwner(otherOwner, 10)).resolves.toEqual([]);
    await expect(queue.summarize(now)).resolves.toEqual([
      {
        kind: 'synthetic.run',
        pending: 1,
        running: 0,
        dead: 1,
        oldestDueAt: now,
      },
    ]);
  });

  it('requeues a dead job once and only for its owner', async () => {
    const [queue, other] = queues();
    const requeue = new RequeueOwnedDeadJobUseCase(queue, clock);
    const jobId = await killed();
    const systemJobId = await killed(null);
    await expect(
      requeue.execute({ jobId, ownerId: otherOwner }),
    ).rejects.toThrow(JobNotFoundError);
    await expect(
      requeue.execute({ jobId: systemJobId, ownerId }),
    ).rejects.toThrow(JobNotFoundError);
    const results = await Promise.all([
      queue.requeueDeadForOwner(jobId, ownerId, now),
      other.requeueDeadForOwner(jobId, ownerId, now),
    ]);
    expect([...results].sort()).toEqual(['not_dead', 'requeued']);
    await expect(requeue.execute({ jobId, ownerId })).rejects.toThrow(
      JobNotDeadError,
    );
    await expect(claimed(queue)).resolves.toMatchObject({ jobId, attempt: 1 });
    await expect(stored(jobId)).resolves.toMatchObject({ requeueCount: 1 });
  });

  it('stores one job when the same key is enqueued concurrently', async () => {
    const [first, second] = queues();
    const job = newJob();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 === 0 ? first : second).enqueue({
          ...job,
          id: randomUUID(),
        }),
      ),
    );
    expect(results.filter(({ created }) => created)).toHaveLength(1);
    expect(new Set(results.map(({ jobId }) => jobId)).size).toBe(1);
    await expect(prisma().backgroundJob.count()).resolves.toBe(1);
  });

  it('refuses a key reused with another payload or owner', async () => {
    const [queue] = queues();
    const job = newJob();
    await queue.enqueue(job);
    for (const change of [
      { payload: { recordId: randomUUID() } },
      { ownerId: otherOwner },
      { ownerId: null },
    ]) {
      await expect(
        queue.enqueue({ ...job, id: randomUUID(), ...change }),
      ).rejects.toThrow(JobDedupeConflictError);
    }
  });

  it('commits or rolls back the job with the business write', async () => {
    const runner = new PrismaTransactionRunner(prisma());
    const accounts = async (): Promise<number> =>
      prisma().account.count({ where: { ownerId } });
    const write = async (fail: boolean): Promise<void> =>
      runner.run(async (): Promise<void> => {
        const transaction = runner.transactionClient;
        await transaction.$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, updated_at) VALUES (${randomUUID()}::uuid, ${ownerId}::uuid, 'Synthetic', 'checking-account', 0, 'BRL', 2, ${now})`;
        await enqueueBackgroundJob(transaction, newJob());
        if (fail) throw new Error('Synthetic failure.');
      });
    const before = await accounts();
    await expect(write(true)).rejects.toThrow('Synthetic failure.');
    await expect(accounts()).resolves.toBe(before);
    await expect(prisma().backgroundJob.count()).resolves.toBe(0);
    await write(false);
    await expect(accounts()).resolves.toBe(before + 1);
    await expect(prisma().backgroundJob.count()).resolves.toBe(1);
  });

  it('hides an uncommitted job from the workers', async () => {
    const [, other] = queues();
    await prisma().$transaction(async (transaction): Promise<void> => {
      await enqueueBackgroundJob(transaction, newJob());
      await expect(claim(other)).resolves.toBeNull();
    });
    await expect(claim(other)).resolves.not.toBeNull();
  });

  it('purges only finished jobs past their retention', async () => {
    const [queue] = queues();
    const purge = new PurgeFinishedJobsUseCase(queue, clock);
    const succeeded = newJob();
    await queue.enqueue(succeeded);
    await queue.complete(await claimed(queue));
    const deadId = await killed();
    const pending = newJob();
    await queue.enqueue(pending);
    const day = 24 * 60 * 60 * 1000;

    advance(7 * day);
    await expect(purge.execute()).resolves.toBe(0);
    advance(1);
    await expect(purge.execute()).resolves.toBe(1);
    await expect(stored(deadId)).resolves.toMatchObject({ status: 'dead' });
    // The dedupe key is free again after retention.
    await expect(
      queue.enqueue({ ...succeeded, id: randomUUID() }),
    ).resolves.toMatchObject({ created: true });

    advance(23 * day);
    await expect(purge.execute()).resolves.toBe(1);
    await expect(
      prisma().backgroundJob.count({ where: { status: 'pending' } }),
    ).resolves.toBe(2);
  });

  it('stores a versioned kind apart from the previous one', async () => {
    const [queue] = queues();
    const job = newJob();
    await queue.enqueue(job);
    const next = defineJob({ kind: 'synthetic.run.v2', fields: {} });
    await expect(
      queue.enqueue(
        factory.create(next, { payload: {}, ownerId, dedupe: ['next'] }),
      ),
    ).resolves.toMatchObject({ created: true });
    await expect(claimed(queue)).resolves.toMatchObject({ jobId: job.id });
    await expect(claim(queue)).resolves.toBeNull();
    await expect(claim(queue, [next.kind])).resolves.toMatchObject({
      kind: 'synthetic.run.v2',
    });
  });

  it('rejects unsafe content and inconsistent states in the schema', async () => {
    const [queue] = queues();
    await expect(
      queue.enqueue({ ...newJob(), dedupeKey: 'person@example.test' }),
    ).rejects.toThrow();
    const job = newJob();
    await queue.enqueue(job);
    for (const data of [
      { status: 'running' },
      { status: 'dead', finishedAt: now },
      { status: 'unknown' },
      { lastErrorCode: 'Free text 12.34' },
      { attempts: 4 },
      { kind: 'synthetic.run.v0' },
    ]) {
      await expect(
        prisma().backgroundJob.update({ where: { id: job.id }, data }),
      ).rejects.toThrow();
    }
  });
});

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { defineJob, JobFactory, jobIdentifier } from '@seshat/application';
import { createPrismaClient, PrismaJobQueue } from '@seshat/database';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { applyMigration } from './support/apply-migration.js';

const processLimitMs = 60_000;
const workerRoot = fileURLToPath(new URL('..', import.meta.url));
const entry = fileURLToPath(
  new URL('./support/job-worker-process.ts', import.meta.url),
);

describe('a worker process with a handler that never ends (ADR-053)', () => {
  let database: PostgresTestDatabase | undefined;
  let client: ReturnType<typeof createPrismaClient>;
  const children = new Set<ChildProcess>();

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    client = createPrismaClient(database.connectionString);
    await applyMigration(client, '20261222155000_create_background_jobs');
  }, 120_000);

  afterEach(async (): Promise<void> => {
    // Only after a failure: each run below already waits for its exit.
    for (const child of children) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  });

  afterAll(async (): Promise<void> => {
    await client.$disconnect();
    await database?.stop();
  });

  /** Node runs the entry itself, so killing the child leaves no other one. */
  async function runWorker(mode: 'hang' | 'finish'): Promise<number | null> {
    const child = spawn(process.execPath, ['--import', 'tsx', entry, mode], {
      cwd: workerRoot,
      env: { ...process.env, DATABASE_URL: database?.connectionString },
      stdio: 'ignore',
    });
    children.add(child);
    const [code] = (await once(child, 'exit', {
      signal: AbortSignal.timeout(processLimitMs),
    })) as [number | null];
    children.delete(child);
    return code;
  }

  it(
    'exits with code 1 and another process finishes the job',
    async () => {
      const recordId = randomUUID();
      const { jobId } = await new PrismaJobQueue(client).enqueue(
        new JobFactory(
          { now: (): Date => new Date() },
          { generate: (): string => randomUUID() },
        ).create(
          defineJob({
            fields: { recordId: jobIdentifier() },
            kind: 'synthetic.run',
          }),
          {
            dedupe: ['record', recordId],
            ownerId: null,
            payload: { recordId },
          },
        ),
      );
      const job = (): ReturnType<typeof client.backgroundJob.findUnique> =>
        client.backgroundJob.findUnique({ where: { id: jobId } });

      expect(await runWorker('hang')).toBe(1);
      // Nothing gave the job back: only the end of the lease frees it.
      expect(await job()).toMatchObject({ attempts: 1, status: 'running' });

      expect(await runWorker('finish')).toBe(0);
      expect(await job()).toMatchObject({
        attempts: 2,
        lastErrorCode: 'lease_expired',
        status: 'succeeded',
      });
    },
    2 * processLimitMs + 20_000,
  );
});

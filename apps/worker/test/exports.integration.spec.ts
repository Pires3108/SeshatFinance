import { randomBytes, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import {
  defineJob,
  ExportAuditEvents,
  JobFactory,
  jobIdentifier,
  RequestExportUseCase,
} from '@seshat/application';
import {
  createPrismaClient,
  PrismaExportAccessReader,
  PrismaExportRequestRepository,
  PrismaJobQueue,
} from '@seshat/database';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startExports } from '../src/exports/start-exports.js';
import { WorkerJobRunner } from '../src/job-runner.js';
import { JobHandlerRegistry } from '../src/jobs/job-handler-registry.js';
import { JobWorker } from '../src/jobs/job-worker.js';
import { applyMigration } from './support/apply-migration.js';

/** Far below the time the export is kept waiting for a table. */
const statementTimeoutMs = 500;
const blockedMs = 4 * statementTimeoutMs;
const quickJob = defineJob({
  fields: { recordId: jobIdentifier() },
  kind: 'synthetic.run',
});

/** As in main.ts: two workers, one queue client, one unlimited client. */
describe('exports through the worker (US-085, ADR-062)', () => {
  let database: PostgresTestDatabase | undefined;
  let prisma: ReturnType<typeof createPrismaClient>;
  let queueClient: ReturnType<typeof createPrismaClient>;
  const clock = { now: (): Date => new Date() };
  const identifiers = { generate: (): string => randomUUID() };

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    prisma = createPrismaClient(database.connectionString);
    queueClient = createPrismaClient(database.connectionString, {
      connectionTimeoutMs: 5_000,
      responseTimeoutMs: 2 * statementTimeoutMs,
      statementTimeoutMs,
    });
    const migrations = await readdir(
      new URL('../../../packages/database/prisma/migrations/', import.meta.url),
    );
    for (const name of migrations.sort())
      if (/^\d/u.test(name)) await applyMigration(prisma, name);
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await queueClient.$disconnect();
    await prisma.$disconnect();
    await database?.stop();
  });

  it('finishes an export slower than the queue limits without delaying other jobs', async () => {
    const owner = randomUUID();
    await prisma.userProfile.create({ data: { id: owner } });
    await prisma.tag.create({
      data: {
        id: randomUUID(),
        name: 'Etiqueta sintética',
        ownerId: owner,
        updatedAt: new Date(),
      },
    });
    const repository = new PrismaExportRequestRepository(prisma);
    const jobs = new JobFactory(clock, identifiers);
    const requests = new RequestExportUseCase(
      repository,
      new PrismaExportAccessReader(prisma),
      jobs,
      clock,
      identifiers,
      new ExportAuditEvents(identifiers, { currentCorrelationId: () => null }),
    );
    const statusOf = async (id: string): Promise<string | undefined> =>
      (await repository.findByIdForOwner(id, owner))?.status;

    const log: object[] = [];
    const report = (entry: object): void => {
      log.push(entry);
    };
    const quickDone: (string | undefined)[] = [];
    const others = new JobWorker(
      new PrismaJobQueue(queueClient),
      new JobHandlerRegistry().register(quickJob, async ({ payload }) => {
        quickDone.push(await statusOf(payload.recordId));
      }),
      clock,
      identifiers,
      new WorkerJobRunner(),
      report,
      (): void => undefined,
    );
    others.start();
    const exports = startExports({
      clock,
      environment: {
        EXPORT_FILE_KEYS: `k1:${randomBytes(32).toString('base64url')}`,
        EXPORTS_ENABLED: 'true',
      },
      identifiers,
      log: report,
      onUnresponsive: (): void => undefined,
      prisma,
      queueClient,
    });
    try {
      // The snapshot waits for this table longer than the queue would.
      const id = await prisma.$transaction(
        async (client) => {
          await client.$executeRaw`LOCK TABLE tags IN ACCESS EXCLUSIVE MODE`;
          const requested = await requests.execute({
            format: 'json',
            idempotencyKey: randomUUID(),
            ownerId: owner,
            selection: { sets: ['tags'], timeZone: 'America/Sao_Paulo' },
          });
          while ((await statusOf(requested.id)) !== 'running') await delay(50);
          await new PrismaJobQueue(prisma).enqueue(
            jobs.create(quickJob, {
              dedupe: ['record', requested.id],
              ownerId: null,
              payload: { recordId: requested.id },
            }),
          );
          while (quickDone.length === 0) await delay(50);
          await delay(blockedMs);
          return requested.id;
        },
        { timeout: 30_000 },
      );
      // The other job ran while the export was still being generated.
      expect(quickDone).toEqual(['running']);
      while ((await statusOf(id)) === 'running') await delay(50);
      expect(await statusOf(id)).toBe('done');
    } finally {
      const stopped = await Promise.all([others.stop(), exports.stop()]);
      expect(stopped).toEqual([true, true]);
    }
    const [job] = await prisma.backgroundJob.findMany({
      where: { kind: 'export.generate' },
    });
    expect(job).toMatchObject({ attempts: 1, status: 'succeeded' });
    expect(log).toEqual([]);
  }, 60_000);
});

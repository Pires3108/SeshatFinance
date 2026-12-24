import { randomUUID } from 'node:crypto';

import {
  DeliverPendingNotificationUseCase,
  JobFactory,
  NOTIFICATION_RETENTION_DAYS,
  notificationDeliveryJob,
  PurgeExpiredNotificationsUseCase,
  RecordNotificationTriggerUseCase,
  RecoverPendingNotificationsUseCase,
} from '@seshat/application';
import {
  createPrismaClient,
  PrismaJobQueue,
  PrismaNotificationRepository,
} from '@seshat/database';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { WorkerJobRunner } from '../src/job-runner.js';
import { JobHandlerRegistry } from '../src/jobs/job-handler-registry.js';
import { JobWorker, type JobWorkerEvent } from '../src/jobs/job-worker.js';
import { deliverNotificationHandler } from '../src/notifications/deliver-notification-handler.js';
import {
  maintainNotifications,
  type NotificationMaintenanceEvent,
} from '../src/notifications/notification-maintenance.js';
import { applyMigration } from './support/apply-migration.js';

const hourMs = 60 * 60 * 1000;
const retentionMs = NOTIFICATION_RETENTION_DAYS * 24 * hourMs;

type TriggerCommand = Parameters<
  RecordNotificationTriggerUseCase['execute']
>[0];

/** The path of a real worker process: queue, handler and hourly work. */
describe('notifications through the worker (US-086, ADR-067)', () => {
  let database: PostgresTestDatabase | undefined;
  let client: ReturnType<typeof createPrismaClient>;
  let repository: PrismaNotificationRepository;
  let delivery: DeliverPendingNotificationUseCase;
  let now = new Date();
  const start = now;
  const clock = { now: (): Date => now };
  const identifiers = { generate: (): string => randomUUID() };
  const logged: unknown[] = [];

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    client = createPrismaClient(database.connectionString);
    await applyMigration(client, '20261222155000_create_background_jobs');
    await applyMigration(client, '20261222170000_notifications');
    repository = new PrismaNotificationRepository(client);
    delivery = new DeliverPendingNotificationUseCase(
      repository,
      clock,
      identifiers,
    );
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await client.$disconnect();
    await database?.stop();
  });

  beforeEach(async (): Promise<void> => {
    now = start;
    logged.length = 0;
    await client.notification.deleteMany();
    await client.notificationMark.deleteMany();
    await client.backgroundJob.deleteMany();
  });

  function worker(): JobWorker {
    return new JobWorker(
      new PrismaJobQueue(client),
      new JobHandlerRegistry().register(
        notificationDeliveryJob,
        deliverNotificationHandler(delivery),
      ),
      { now: (): Date => new Date() },
      identifiers,
      new WorkerJobRunner((entry): void => {
        logged.push(entry);
      }),
      (event: JobWorkerEvent): void => {
        logged.push(event);
      },
      (): void => {
        throw new Error('The handler was expected to settle.');
      },
    );
  }

  async function record(): Promise<
    Readonly<{ markId: string; accountId: string; ownerId: string }>
  > {
    const accountId = randomUUID();
    const ownerId = randomUUID();
    const today = now.toISOString().slice(0, 10);
    // The worker has no direct dependency on the domain package, and only the
    // text of the date is read.
    const command = {
      ownerId,
      referenceDate: { toString: (): string => today },
      source: { accountId, kind: 'account' },
      trigger: 'balance_negative',
    } as TriggerCommand;
    const { markId } = await new RecordNotificationTriggerUseCase(
      repository,
      new JobFactory(clock, identifiers),
      clock,
      identifiers,
    ).execute(command);
    return { accountId, markId, ownerId };
  }

  async function maintain(): Promise<readonly NotificationMaintenanceEvent[]> {
    const events: NotificationMaintenanceEvent[] = [];
    await maintainNotifications(
      new RecoverPendingNotificationsUseCase(repository, delivery, clock),
      new PurgeExpiredNotificationsUseCase(repository, clock),
      (event): void => {
        events.push(event);
      },
    );
    return events;
  }

  it('delivers once when the same job runs again, without identifiers in logs', async () => {
    const { accountId, markId, ownerId } = await record();
    expect(await worker().runOnce()).toBe(true);
    // As if the outcome of the first run had been lost.
    await client.backgroundJob.updateMany({
      data: { finishedAt: null, status: 'pending' },
    });
    expect(await worker().runOnce()).toBe(true);

    expect(await client.notification.count({ where: { markId } })).toBe(1);
    expect(await client.backgroundJob.findMany()).toMatchObject([
      { attempts: 2, lastErrorCode: null, status: 'succeeded' },
    ]);
    const output = JSON.stringify(logged);
    for (const secret of [accountId, markId, ownerId])
      expect(output).not.toContain(secret);
  });

  it('delivers once when a worker and the recovery handle the mark together', async () => {
    const { markId } = await record();
    await Promise.all([
      worker().runOnce(),
      delivery.execute(markId),
      delivery.execute(markId),
    ]);
    expect(await client.notification.count({ where: { markId } })).toBe(1);
  });

  it('recovers a mark whose job died, after one hour', async () => {
    const { markId } = await record();
    await client.backgroundJob.updateMany({
      data: {
        finishedAt: now,
        lastErrorCode: 'unexpected_error',
        status: 'dead',
      },
    });
    now = new Date(start.getTime() + hourMs - 1);
    expect(await maintain()).toEqual([]);
    now = new Date(start.getTime() + hourMs);
    expect(await maintain()).toEqual([
      { action: 'notification_recovery', failed: 0, recovered: 1 },
    ]);
    expect(await maintain()).toEqual([]);
    expect(await client.notification.count({ where: { markId } })).toBe(1);
  });

  it('purges at exactly 90 days and keeps the mark', async () => {
    const { markId } = await record();
    await worker().runOnce();
    now = new Date(start.getTime() + retentionMs - 1);
    expect(await maintain()).toEqual([]);
    now = new Date(start.getTime() + retentionMs);
    expect(await maintain()).toEqual([
      { action: 'notification_purge', deleted: 1, hasMore: false },
    ]);
    expect(await client.notification.count()).toBe(0);
    expect(
      await client.notificationMark.findUnique({ where: { id: markId } }),
    ).toMatchObject({ conditionEndedAt: null, state: 'delivered' });
  });

  it('stops before the transaction when the attempt was already aborted', async () => {
    const { markId, ownerId } = await record();
    await expect(
      deliverNotificationHandler(delivery)({
        attempt: 1,
        expiresAt: null,
        jobId: randomUUID(),
        ownerId,
        payload: { markId },
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
    expect(await client.notification.count()).toBe(0);
  });
});

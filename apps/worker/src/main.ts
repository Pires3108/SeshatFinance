import {
  AnonymizeDueCounterpartiesUseCase,
  ArchiveExpiredOptionalEventsUseCase,
  DeliverPendingNotificationUseCase,
  EliminateExpiredTrashUseCase,
  notificationDeliveryJob,
  PurgeAbandonedImportStagingUseCase,
  PurgeExpiredNotificationsUseCase,
  PurgeFinishedJobsUseCase,
  RecoverPendingNotificationsUseCase,
  SummarizeJobQueueUseCase,
  TrashEliminator,
} from '@seshat/application';
import {
  PrismaCounterpartyRepository,
  PrismaForecastEventRepository,
  PrismaImportBatchRepository,
  PrismaJobQueue,
  PrismaNotificationRepository,
  PrismaTransactionRepository,
  PrismaTransferRepository,
  PrismaTrashEliminationRepository,
  createPrismaClient,
} from '@seshat/database';
import { randomUUID } from 'node:crypto';

import { startExports } from './exports/start-exports.js';
import { createHealthServer } from './health-server.js';
import { WorkerJobRunner } from './job-runner.js';
import { JobHandlerRegistry } from './jobs/job-handler-registry.js';
import { reportJobQueue } from './jobs/job-queue-report.js';
import { JobWorker } from './jobs/job-worker.js';
import { deliverNotificationHandler } from './notifications/deliver-notification-handler.js';
import { maintainNotifications } from './notifications/notification-maintenance.js';

const retentionCheckIntervalMs = 60 * 60 * 1000;
/**
 * Every queue statement is short. The sum stays below the 20 s between lease
 * renewals, so a blocked renewal ends before the next one is due.
 */
const jobQueueWaitLimits = {
  connectionTimeoutMs: 5_000,
  responseTimeoutMs: 12_000,
  statementTimeoutMs: 10_000,
};

export async function bootstrap(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.length === 0)
    throw new Error('DATABASE_URL is required for counterparty retention.');

  const server = createHealthServer();
  const port = Number.parseInt(process.env.WORKER_PORT ?? '3002', 10);

  await new Promise<void>((resolve, reject): void => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });

  const prisma = createPrismaClient(databaseUrl);
  const clock = { now: (): Date => new Date() };
  const identifiers = { generate: (): string => randomUUID() };
  const retention = new AnonymizeDueCounterpartiesUseCase(
    new PrismaCounterpartyRepository(prisma),
    clock,
  );
  const transactions = new PrismaTransactionRepository(prisma);
  const trash = new PrismaTrashEliminationRepository(prisma);
  // RNF-056: eliminate eligible items kept in the trash for over 30 days.
  const trashRetention = new EliminateExpiredTrashUseCase(
    trash,
    new TrashEliminator(
      transactions,
      transactions,
      new PrismaTransferRepository(prisma),
      trash,
      clock,
      identifiers,
    ),
    clock,
  );
  // US-063: persist the archive of optional future events 14 days past due.
  const forecastArchive = new ArchiveExpiredOptionalEventsUseCase(
    new PrismaForecastEventRepository(prisma),
    clock,
    identifiers,
  );
  // ADR-051: unconfirmed import staging is purged after 7 days.
  const importStagingPurge = new PurgeAbandonedImportStagingUseCase(
    new PrismaImportBatchRepository(prisma),
    clock,
  );
  // ADR-067: delivery by job, plus hourly recovery and 90-day purge.
  const notifications = new PrismaNotificationRepository(prisma);
  const notificationDelivery = new DeliverPendingNotificationUseCase(
    notifications,
    clock,
    identifiers,
  );
  const notificationRecovery = new RecoverPendingNotificationsUseCase(
    notifications,
    notificationDelivery,
    clock,
  );
  const notificationPurge = new PurgeExpiredNotificationsUseCase(
    notifications,
    clock,
  );
  // ADR-053: the claim loop must not hang on the database, so it has its own
  // connections with short limits. The hourly work keeps the unlimited ones.
  const queueClient = createPrismaClient(databaseUrl, jobQueueWaitLimits);
  const jobQueue = new PrismaJobQueue(prisma);
  const log = (entry: object): void => {
    process.stdout.write(
      `${JSON.stringify({ service: 'worker', ...entry })}\n`,
    );
  };
  const jobWorker = new JobWorker(
    new PrismaJobQueue(queueClient),
    // Each asynchronous story registers its handler here.
    new JobHandlerRegistry().register(
      notificationDeliveryJob,
      deliverNotificationHandler(notificationDelivery),
    ),
    clock,
    identifiers,
    new WorkerJobRunner(),
    log,
    // A handler ignored its abort: only a new process can stop it safely.
    (): void => {
      process.exit(1);
    },
  );
  const finishedJobPurge = new PurgeFinishedJobsUseCase(jobQueue, clock);
  const jobQueueSummary = new SummarizeJobQueueUseCase(jobQueue, clock);
  let running = false;
  const checkRetention = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await retention.execute();
    } catch {
      process.stderr.write('Counterparty retention check failed.\n');
    }
    try {
      await trashRetention.execute();
    } catch {
      process.stderr.write('Trash retention check failed.\n');
    }
    try {
      const { failed } = await forecastArchive.execute();
      // Category only: no ids, owners or amounts leave the process.
      if (failed > 0) {
        process.stderr.write(
          `Forecast archive: ${String(failed)} event(s) failed to archive.\n`,
        );
      }
    } catch {
      process.stderr.write('Forecast archive check failed.\n');
    }
    try {
      await importStagingPurge.execute();
    } catch {
      process.stderr.write('Import staging purge failed.\n');
    }
    try {
      await maintainNotifications(notificationRecovery, notificationPurge, log);
    } catch {
      process.stderr.write('Notification maintenance failed.\n');
    }
    try {
      await finishedJobPurge.execute();
      const summary = await jobQueueSummary.execute();
      reportJobQueue(summary, clock.now()).forEach(log);
    } catch {
      process.stderr.write('Job queue maintenance failed.\n');
    } finally {
      running = false;
    }
  };
  void checkRetention();
  const interval = setInterval((): void => {
    void checkRetention();
  }, retentionCheckIntervalMs);
  jobWorker.start();
  // ADR-062: exports run apart, so they never delay the other jobs.
  const exports = startExports({
    clock,
    environment: process.env,
    identifiers,
    log,
    onUnresponsive: (): void => {
      process.exit(1);
    },
    prisma,
    queueClient,
  });

  const shutdown = (): void => {
    clearInterval(interval);
    // Liveness stays up while the current job drains.
    void Promise.all([jobWorker.stop(), exports.stop()]).then((stopped) => {
      if (stopped.includes(false)) process.exit(1);
      server.close((error): void => {
        process.exitCode = error === undefined ? 0 : 1;
        void queueClient.$disconnect();
        void prisma.$disconnect();
      });
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.env.NODE_ENV !== 'test') {
  await bootstrap();
}

import {
  exportGenerationJob,
  GenerateExportUseCase,
  PurgeExportsUseCase,
  type Clock,
  type IdentifierGenerator,
} from '@seshat/application';
import {
  PrismaExportAccessReader,
  PrismaExportFileStore,
  PrismaExportRequestRepository,
  PrismaExportSnapshotReader,
  PrismaJobQueue,
  readExportConfiguration,
  type createPrismaClient,
} from '@seshat/database';

import { WorkerJobRunner } from '../job-runner.js';
import { JobHandlerRegistry } from '../jobs/job-handler-registry.js';
import { JobWorker } from '../jobs/job-worker.js';
import { ExportCleanup } from './export-cleanup.js';
import { exportJobHandler } from './export-job-handler.js';

export type RunningExports = Readonly<{
  /** False when the current job ignored its abort: the process must exit. */
  stop(): Promise<boolean>;
}>;

/**
 * Exports in a JobWorker of their own, so that a long one never delays the
 * other jobs (ADR-053, ADR-062). While the feature is off no export job is
 * claimed, but the cleanup runs, so files left behind still expire.
 */
export function startExports(
  input: Readonly<{
    prisma: ReturnType<typeof createPrismaClient>;
    /** With short wait limits, only for the queue: a generation takes minutes. */
    queueClient: ReturnType<typeof createPrismaClient>;
    clock: Clock;
    identifiers: IdentifierGenerator;
    environment: Readonly<Record<string, string | undefined>>;
    log: (entry: object) => void;
    onUnresponsive: () => void;
  }>,
): RunningExports {
  const { clock, identifiers, log, prisma } = input;
  const configuration = readExportConfiguration(input.environment);
  if (configuration.status === 'invalid')
    log({ action: 'export_configuration_invalid' });
  const exports = new PrismaExportRequestRepository(prisma);
  const files = new PrismaExportFileStore(
    prisma,
    configuration.status === 'enabled' ? configuration.keys : [],
  );
  const handlers = new JobHandlerRegistry();
  if (configuration.status === 'enabled')
    handlers.register(
      exportGenerationJob,
      exportJobHandler(
        new GenerateExportUseCase(
          exports,
          new PrismaExportAccessReader(prisma),
          new PrismaExportSnapshotReader(prisma),
          files,
          clock,
          identifiers,
        ),
        clock,
      ),
    );
  const worker = new JobWorker(
    new PrismaJobQueue(input.queueClient),
    handlers,
    clock,
    identifiers,
    new WorkerJobRunner(),
    log,
    input.onUnresponsive,
  );
  const cleanup = new ExportCleanup(
    new PurgeExportsUseCase(exports, files, clock),
    log,
  );
  worker.start();
  cleanup.start();
  return {
    stop: (): Promise<boolean> => {
      cleanup.stop();
      return worker.stop();
    },
  };
}

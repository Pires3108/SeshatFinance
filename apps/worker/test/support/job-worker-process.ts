import { randomUUID } from 'node:crypto';

import { defineJob, jobIdentifier } from '@seshat/application';
import { createPrismaClient, PrismaJobQueue } from '@seshat/database';

import { WorkerJobRunner } from '../../src/job-runner.js';
import { JobHandlerRegistry } from '../../src/jobs/job-handler-registry.js';
import { JobWorker } from '../../src/jobs/job-worker.js';

/**
 * One worker process with short limits. `hang` never settles its handler and
 * ignores the abort; `finish` succeeds and then stops the process normally.
 */
const [mode] = process.argv.slice(2);
const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined || (mode !== 'hang' && mode !== 'finish'))
  throw new Error('A database and a mode are required.');

const client = createPrismaClient(databaseUrl);
const definition = defineJob({
  fields: { recordId: jobIdentifier() },
  kind: 'synthetic.run',
  timeoutMs: 300,
  transactionTimeoutMs: 100,
});
let handled = (): void => undefined;
const finished = new Promise<void>((resolve): void => {
  handled = resolve;
});
const worker = new JobWorker(
  new PrismaJobQueue(client),
  new JobHandlerRegistry().register(definition, () => {
    if (mode === 'hang') return new Promise<void>((): void => undefined);
    handled();
    return Promise.resolve();
  }),
  { now: (): Date => new Date() },
  { generate: (): string => randomUUID() },
  new WorkerJobRunner((): void => undefined),
  (): void => undefined,
  // As in main.ts.
  (): void => {
    process.exit(1);
  },
  {
    drainMs: 5_000,
    hardLimitMs: 300,
    leaseMs: 1_500,
    pollIntervalMs: 50,
    settleRetryMs: 50,
    stopLimitMs: 10_000,
  },
);
worker.start();
await finished;
// Waits for the outcome to be stored.
await worker.stop();
await client.$disconnect();

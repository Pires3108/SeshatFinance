import type { Clock } from '../ports/clock.js';
import type {
  DeadJob,
  JobAdministration,
  JobQueueSummary,
} from './job-queue.js';

const dayMs = 24 * 60 * 60 * 1000;
export const SUCCEEDED_JOB_RETENTION_DAYS = 7;
export const DEAD_JOB_RETENTION_DAYS = 30;
export const MAX_DEAD_JOBS_LISTED = 100;
const purgeBatchSize = 1000;

/** Also raised for another owner's job, so its existence is not revealed. */
export class JobNotFoundError extends Error {
  public constructor() {
    super('The job was not found.');
    this.name = 'JobNotFoundError';
  }
}

export class JobNotDeadError extends Error {
  public constructor() {
    super('Only a dead job can be requeued.');
    this.name = 'JobNotDeadError';
  }
}

/** The deadline of the job has passed, so a new attempt could never run. */
export class JobDeadlineExceededError extends Error {
  public constructor() {
    super('The job deadline has passed.');
    this.name = 'JobDeadlineExceededError';
  }
}

export class ListOwnedDeadJobsUseCase {
  public constructor(private readonly jobs: JobAdministration) {}

  public async execute(
    command: Readonly<{ ownerId: string }>,
  ): Promise<readonly DeadJob[]> {
    return this.jobs.listDeadForOwner(command.ownerId, MAX_DEAD_JOBS_LISTED);
  }
}

/**
 * Gives a dead job a new round of attempts. Only its owner may do it; system
 * jobs have no owner and cannot be requeued through this use case.
 */
export class RequeueOwnedDeadJobUseCase {
  public constructor(
    private readonly jobs: JobAdministration,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: Readonly<{ jobId: string; ownerId: string }>,
  ): Promise<void> {
    const result = await this.jobs.requeueDeadForOwner(
      command.jobId,
      command.ownerId,
      this.clock.now(),
    );
    if (result === 'not_found') throw new JobNotFoundError();
    if (result === 'not_dead') throw new JobNotDeadError();
    if (result === 'expired') throw new JobDeadlineExceededError();
  }
}

export class SummarizeJobQueueUseCase {
  public constructor(
    private readonly jobs: JobAdministration,
    private readonly clock: Clock,
  ) {}

  public async execute(): Promise<readonly JobQueueSummary[]> {
    return this.jobs.summarize(this.clock.now());
  }
}

/** Retention: a purged job also frees its dedupe key. */
export class PurgeFinishedJobsUseCase {
  public constructor(
    private readonly jobs: JobAdministration,
    private readonly clock: Clock,
  ) {}

  public async execute(): Promise<number> {
    const now = this.clock.now().getTime();
    const cutoff = {
      succeededBefore: new Date(now - SUCCEEDED_JOB_RETENTION_DAYS * dayMs),
      deadBefore: new Date(now - DEAD_JOB_RETENTION_DAYS * dayMs),
    };
    let purged = 0;
    let batch: number;
    do {
      batch = await this.jobs.purgeFinished(cutoff, purgeBatchSize);
      purged += batch;
    } while (batch === purgeBatchSize);
    return purged;
  }
}

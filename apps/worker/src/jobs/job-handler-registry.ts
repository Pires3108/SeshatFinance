import {
  parseJobPayload,
  type JobDefinition,
  type JobPayload,
  type JobPayloadFields,
} from '@seshat/application';

export type JobExecution<Fields extends JobPayloadFields> = Readonly<{
  jobId: string;
  ownerId: string | null;
  payload: JobPayload<Fields>;
  attempt: number;
  /** Absolute deadline of the job; no effect may be stored after it. */
  expiresAt: Date | null;
  /** Aborted on timeout, deadline, lost lease or shutdown; long handlers must obey it. */
  signal: AbortSignal;
}>;

/**
 * Handlers must be idempotent: delivery is at least once. Failures are
 * declared with JobFailedError. A handler that outlives its abort for too long
 * makes the process exit, and CPU-bound work must run outside the main thread
 * or the lease cannot be renewed (ADR-053).
 */
export type JobHandler<Fields extends JobPayloadFields> = (
  execution: JobExecution<Fields>,
) => Promise<void>;

export type RegisteredJob = Readonly<{
  definition: JobDefinition;
  /** Validates the stored payload, then calls the handler. */
  execute(
    execution: Omit<JobExecution<JobPayloadFields>, 'payload'> &
      Readonly<{ payload: unknown }>,
  ): Promise<void>;
}>;

export class JobHandlerRegistry {
  private readonly jobs = new Map<string, RegisteredJob>();

  public get kinds(): readonly string[] {
    return [...this.jobs.keys()];
  }

  public register<Fields extends JobPayloadFields>(
    definition: JobDefinition<Fields>,
    handler: JobHandler<Fields>,
  ): this {
    if (this.jobs.has(definition.kind)) {
      throw new Error('A handler is already registered for this job kind.');
    }
    this.jobs.set(definition.kind, {
      definition,
      execute: async (execution): Promise<void> => {
        const payload = parseJobPayload(definition, execution.payload);
        await handler({ ...execution, payload });
      },
    });
    return this;
  }

  public find(kind: string): RegisteredJob | undefined {
    return this.jobs.get(kind);
  }
}

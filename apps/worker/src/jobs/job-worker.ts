import {
  decideJobFailure,
  JobFailedError,
  type ClaimedJob,
  type Clock,
  type IdentifierGenerator,
  type JobConsumer,
} from '@seshat/application';

import type { WorkerJobRunner } from '../job-runner.js';
import type {
  JobHandlerRegistry,
  RegisteredJob,
} from './job-handler-registry.js';

/** Operational event: kinds, codes and counters only, never identifiers. */
export type JobWorkerEvent = Readonly<{
  action:
    | 'job_retry_scheduled'
    | 'job_dead'
    | 'job_lease_expired'
    | 'job_lease_lost'
    | 'job_released'
    | 'job_abandoned'
    | 'job_loop_error';
  kind?: string;
  attempt?: number;
  errorCode?: string;
}>;

export type JobWorkerOptions = Readonly<{
  pollIntervalMs: number;
  leaseMs: number;
  /** How long shutdown waits for the current job before aborting it. */
  drainMs: number;
  /** How long an aborted handler has to settle before being abandoned. */
  abortGraceMs: number;
}>;

export const defaultJobWorkerOptions: JobWorkerOptions = {
  pollIntervalMs: 2_000,
  leaseMs: 60_000,
  drainMs: 10_000,
  abortGraceMs: 5_000,
};

type AbortCause = 'timeout' | 'deadline' | 'lease_lost' | 'shutdown';
type HandlerResult =
  | Readonly<{ status: 'succeeded' }>
  | Readonly<{ status: 'failed'; error: unknown }>
  | Readonly<{ status: 'abandoned' }>;

/** Aborts one running handler, keeping the first cause. */
class JobInterruption {
  private readonly controller = new AbortController();
  private firstCause: AbortCause | undefined;

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public get cause(): AbortCause | undefined {
    return this.firstCause;
  }

  public abort(cause: AbortCause): void {
    this.firstCause ??= cause;
    this.controller.abort();
  }
}

/**
 * Runs one job at a time for the registered kinds. Use another instance,
 * with its own registry, to give a kind its own concurrency.
 */
export class JobWorker {
  private stopping = false;
  private loop: Promise<void> | undefined;
  private current: JobInterruption | undefined;
  private wake: (() => void) | undefined;

  public constructor(
    private readonly queue: JobConsumer,
    private readonly handlers: JobHandlerRegistry,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly runner: WorkerJobRunner,
    private readonly report: (event: JobWorkerEvent) => void,
    private readonly options: JobWorkerOptions = defaultJobWorkerOptions,
  ) {}

  /** Without registered kinds there is nothing to poll for. */
  public start(): void {
    if (this.loop !== undefined || this.handlers.kinds.length === 0) return;
    this.loop = this.run();
  }

  /**
   * Stops claiming and waits for the current job. After the drain time the
   * handler is aborted and its job goes back to the queue.
   */
  public async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    const loop = this.loop;
    if (loop === undefined) return;
    const drain = setTimeout((): void => {
      this.current?.abort('shutdown');
    }, this.options.drainMs);
    try {
      await loop;
    } finally {
      clearTimeout(drain);
    }
  }

  /** Recovers expired leases and runs at most one job. */
  public async runOnce(): Promise<boolean> {
    for (const job of await this.queue.recoverExpired(this.clock.now())) {
      this.report({
        action: job.dead ? 'job_dead' : 'job_lease_expired',
        kind: job.kind,
        attempt: job.attempt,
        errorCode: job.errorCode,
      });
    }
    const now = this.clock.now();
    const leaseExpiresAt = this.leaseExpiry(now);
    const job = await this.queue.claimNext({
      kinds: this.handlers.kinds,
      leaseToken: this.identifiers.generate(),
      now,
      leaseExpiresAt,
    });
    if (job === null) return false;
    const registered = this.handlers.find(job.kind);
    if (this.stopping || registered === undefined) {
      await this.release(job);
      return false;
    }
    await this.process(job, registered, leaseExpiresAt);
    return true;
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      let worked = false;
      try {
        worked = await this.runOnce();
      } catch {
        // The error may hold connection or query details: report the fact only.
        this.report({ action: 'job_loop_error' });
      }
      if (!worked) await this.idle();
    }
  }

  private async idle(): Promise<void> {
    if (this.stopping) return;
    await new Promise<void>((resolve): void => {
      const timer = setTimeout(resolve, this.options.pollIntervalMs);
      this.wake = (): void => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wake = undefined;
  }

  private leaseExpiry(now: Date): Date {
    return new Date(now.getTime() + this.options.leaseMs);
  }

  private async process(
    job: ClaimedJob,
    registered: RegisteredJob,
    leaseExpiresAt: Date,
  ): Promise<void> {
    const interruption = new JobInterruption();
    this.current = interruption;
    const stopHeartbeat = this.keepLease(job, interruption, leaseExpiresAt);
    const { timeoutMs } = registered.definition;
    const remainingMs =
      job.expiresAt === null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, job.expiresAt.getTime() - this.clock.now().getTime());
    const timeout = setTimeout(
      (): void => {
        interruption.abort(remainingMs <= timeoutMs ? 'deadline' : 'timeout');
      },
      Math.min(timeoutMs, remainingMs),
    );
    const result = await this.execute(job, registered, interruption);
    // Nothing may interrupt the attempt while its outcome is being stored.
    clearTimeout(timeout);
    stopHeartbeat();
    this.current = undefined;
    await this.settle(job, registered, result, interruption.cause);
  }

  private async execute(
    job: ClaimedJob,
    registered: RegisteredJob,
    interruption: JobInterruption,
  ): Promise<HandlerResult> {
    const handled = this.runner
      .run({ correlationId: job.correlationId }, () =>
        registered.execute({
          jobId: job.jobId,
          ownerId: job.ownerId,
          payload: job.payload,
          attempt: job.attempt,
          expiresAt: job.expiresAt,
          signal: interruption.signal,
        }),
      )
      .then(
        (): HandlerResult => ({ status: 'succeeded' }),
        (error: unknown): HandlerResult => ({ status: 'failed', error }),
      );
    let grace: NodeJS.Timeout | undefined;
    const abandoned = new Promise<HandlerResult>((resolve): void => {
      interruption.signal.addEventListener('abort', (): void => {
        grace = setTimeout((): void => {
          resolve({ status: 'abandoned' });
        }, this.options.abortGraceMs);
      });
    });
    try {
      return await Promise.race([handled, abandoned]);
    } finally {
      clearTimeout(grace);
    }
  }

  private async settle(
    job: ClaimedJob,
    registered: RegisteredJob,
    result: HandlerResult,
    cause: AbortCause | undefined,
  ): Promise<void> {
    if (result.status === 'abandoned') {
      this.report({
        action: 'job_abandoned',
        kind: job.kind,
        attempt: job.attempt,
      });
      // Still running in this process: only the lease expiry may free it.
      if (cause === 'shutdown') return;
    }
    if (cause === 'lease_lost') {
      this.reportLeaseLost(job);
      return;
    }
    if (result.status === 'succeeded') {
      if (!(await this.queue.complete(job, this.clock.now()))) {
        this.reportLeaseLost(job);
      }
      return;
    }
    if (cause === 'shutdown') {
      await this.release(job);
      return;
    }
    let error = result.status === 'failed' ? result.error : undefined;
    if (cause === 'timeout') error = new JobFailedError('timed_out');
    if (cause === 'deadline') {
      error = new JobFailedError('deadline_exceeded', { retryable: false });
    }
    await this.fail(job, registered, error);
  }

  private async fail(
    job: ClaimedJob,
    registered: RegisteredJob,
    error: unknown,
  ): Promise<void> {
    const now = this.clock.now();
    const decision = decideJobFailure(registered.definition, job, error, now);
    const stored =
      decision.outcome === 'dead'
        ? await this.queue.bury(job, now, decision.errorCode)
        : await this.queue.retryLater(job, now, decision);
    if (!stored) {
      this.reportLeaseLost(job);
      return;
    }
    this.report({
      action: decision.outcome === 'dead' ? 'job_dead' : 'job_retry_scheduled',
      kind: job.kind,
      attempt: job.attempt,
      errorCode: decision.errorCode,
    });
  }

  private async release(job: ClaimedJob): Promise<void> {
    if (await this.queue.release(job, this.clock.now())) {
      this.report({
        action: 'job_released',
        kind: job.kind,
        attempt: job.attempt,
      });
    } else {
      this.reportLeaseLost(job);
    }
  }

  private reportLeaseLost(job: ClaimedJob): void {
    this.report({
      action: 'job_lease_lost',
      kind: job.kind,
      attempt: job.attempt,
    });
  }

  /**
   * Renews the lease at a third of its duration. Aborts the handler when the
   * lease is gone, or when the database could not confirm it before expiry.
   */
  private keepLease(
    job: ClaimedJob,
    interruption: JobInterruption,
    leaseExpiresAt: Date,
  ): () => void {
    let active = true;
    let renewing = false;
    let expiresAt = leaseExpiresAt;
    const renew = async (): Promise<void> => {
      if (renewing) return;
      renewing = true;
      const now = this.clock.now();
      const next = this.leaseExpiry(now);
      let held: boolean;
      try {
        held = await this.queue.renew(job, now, next);
        if (held) expiresAt = next;
      } catch {
        held = this.clock.now() < expiresAt;
      } finally {
        renewing = false;
      }
      if (active && !held) interruption.abort('lease_lost');
    };
    const heartbeat = setInterval((): void => {
      if (this.clock.now() >= expiresAt) interruption.abort('lease_lost');
      else void renew();
    }, this.options.leaseMs / 3);
    return (): void => {
      active = false;
      clearInterval(heartbeat);
    };
  }
}

import {
  decideJobFailure,
  JobAbortedError,
  JobFailedError,
  type ClaimedJob,
  type Clock,
  type IdentifierGenerator,
  type JobAbortCause,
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
    | 'job_settle_retry'
    | 'job_unresponsive'
    | 'job_loop_error';
  kind?: string;
  attempt?: number;
  errorCode?: string;
}>;

export type JobWorkerOptions = Readonly<{
  pollIntervalMs: number;
  leaseMs: number;
  /** Delay before storing the outcome of a job again after a queue error. */
  settleRetryMs: number;
  /** How long shutdown waits for the current job before aborting it. */
  drainMs: number;
  /** Overall limit of stop(), drain included. */
  stopLimitMs: number;
  /** How long an aborted handler may still run before the process must exit. */
  hardLimitMs: number;
}>;

export const defaultJobWorkerOptions: JobWorkerOptions = {
  pollIntervalMs: 2_000,
  leaseMs: 60_000,
  settleRetryMs: 1_000,
  drainMs: 10_000,
  stopLimitMs: 20_000,
  hardLimitMs: 60_000,
};

type HandlerResult =
  | Readonly<{ status: 'succeeded' }>
  | Readonly<{ status: 'failed'; error: unknown }>
  | Readonly<{ status: 'unresponsive' }>;

type HeldLease = Readonly<{ isHeld(): boolean; stop(): void }>;

/** Aborts one running handler, keeping the first cause. */
class JobInterruption {
  private readonly controller = new AbortController();
  private firstCause: JobAbortCause | undefined;

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public get cause(): JobAbortCause | undefined {
    return this.firstCause;
  }

  public abort(cause: JobAbortCause): void {
    this.firstCause ??= cause;
    this.controller.abort(new JobAbortedError(this.firstCause));
  }
}

/**
 * Runs one job at a time for the registered kinds. Use another instance,
 * with its own registry, to give a kind its own concurrency.
 *
 * JavaScript cannot stop a running handler. After an abort the worker keeps
 * the lease and claims nothing until the handler settles. Past the hard limit
 * it calls `onUnresponsive`, which must end the process: only then may the
 * lease expire and another attempt start.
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
    private readonly onUnresponsive: () => void,
    private readonly options: JobWorkerOptions = defaultJobWorkerOptions,
  ) {}

  /** Without registered kinds there is nothing to poll for. */
  public start(): void {
    if (this.loop !== undefined || this.handlers.kinds.length === 0) return;
    this.loop = this.run();
  }

  /**
   * Stops claiming and waits for the current job. After the drain time the
   * handler is aborted and its job goes back to the queue. Returns false when
   * the overall limit passed first: the process must then exit.
   */
  public async stop(): Promise<boolean> {
    this.stopping = true;
    this.wake?.();
    const loop = this.loop;
    if (loop === undefined) return true;
    const drain = setTimeout((): void => {
      this.current?.abort('shutdown');
    }, this.options.drainMs);
    let limit: NodeJS.Timeout | undefined;
    const limited = new Promise<boolean>((resolve): void => {
      limit = setTimeout((): void => {
        resolve(false);
      }, this.options.stopLimitMs);
    });
    try {
      return await Promise.race([loop.then((): boolean => true), limited]);
    } finally {
      clearTimeout(drain);
      clearTimeout(limit);
    }
  }

  /** Recovers expired leases and runs at most one job. */
  public async runOnce(): Promise<boolean> {
    for (const job of await this.queue.recoverExpired()) {
      this.report({
        action: job.dead ? 'job_dead' : 'job_lease_expired',
        kind: job.kind,
        attempt: job.attempt,
        errorCode: job.errorCode,
      });
    }
    // Measured before the claim, so the local view never outlives the lease.
    const leaseExpiresAt = this.leaseExpiry();
    const job = await this.queue.claimNext({
      kinds: this.handlers.kinds,
      leaseToken: this.identifiers.generate(),
      leaseMs: this.options.leaseMs,
    });
    if (job === null) return false;
    const registered = this.handlers.find(job.kind);
    if (this.stopping || registered === undefined) {
      this.reportRelease(job, await this.queue.release(job));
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

  private leaseExpiry(): number {
    return this.clock.now().getTime() + this.options.leaseMs;
  }

  private async process(
    job: ClaimedJob,
    registered: RegisteredJob,
    leaseExpiresAt: number,
  ): Promise<void> {
    const interruption = new JobInterruption();
    this.current = interruption;
    const lease = this.keepLease(job, interruption, leaseExpiresAt);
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
    clearTimeout(timeout);
    try {
      if (result.status === 'unresponsive') {
        this.stopping = true;
        this.report({
          action: 'job_unresponsive',
          kind: job.kind,
          attempt: job.attempt,
        });
        this.onUnresponsive();
        return;
      }
      await this.settle(job, registered, result, interruption.cause, lease);
    } finally {
      lease.stop();
      this.current = undefined;
    }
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
    let settled = false;
    let limit: NodeJS.Timeout | undefined;
    const unresponsive = new Promise<HandlerResult>((resolve): void => {
      interruption.signal.addEventListener('abort', (): void => {
        if (settled) return;
        limit = setTimeout((): void => {
          resolve({ status: 'unresponsive' });
        }, this.options.hardLimitMs);
      });
    });
    try {
      return await Promise.race([handled, unresponsive]);
    } finally {
      settled = true;
      clearTimeout(limit);
    }
  }

  private async settle(
    job: ClaimedJob,
    registered: RegisteredJob,
    result: Exclude<HandlerResult, { status: 'unresponsive' }>,
    cause: JobAbortCause | undefined,
    lease: HeldLease,
  ): Promise<void> {
    if (cause === 'lease_lost') {
      this.reportLeaseLost(job);
      return;
    }
    if (result.status === 'succeeded') {
      const stored = await this.store(job, lease, () =>
        this.queue.complete(job),
      );
      if (!stored) this.reportLeaseLost(job);
      return;
    }
    if (cause === 'shutdown') {
      this.reportRelease(
        job,
        await this.store(job, lease, () => this.queue.release(job)),
      );
      return;
    }
    let { error } = result;
    if (cause === 'timeout') error = new JobFailedError('timed_out');
    if (cause === 'deadline') {
      error = new JobFailedError('deadline_exceeded', { retryable: false });
    }
    const decision = decideJobFailure(
      registered.definition,
      job,
      error,
      this.clock.now(),
    );
    const stored = await this.store(job, lease, () =>
      decision.outcome === 'dead'
        ? this.queue.bury(job, decision.errorCode)
        : this.queue.retryLater(job, decision),
    );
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

  /**
   * Stores the outcome, trying again after a queue error so that a finished
   * handler does not run twice. Gives up when the lease is gone, or after one
   * lease duration if renewals succeed but the outcome is always refused.
   */
  private async store(
    job: ClaimedJob,
    lease: HeldLease,
    write: () => Promise<boolean>,
  ): Promise<boolean> {
    const giveUpAt = this.leaseExpiry();
    while (lease.isHeld() && this.clock.now().getTime() < giveUpAt) {
      try {
        return await write();
      } catch {
        this.report({
          action: 'job_settle_retry',
          kind: job.kind,
          attempt: job.attempt,
        });
      }
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, this.options.settleRetryMs);
      });
    }
    return false;
  }

  private reportRelease(job: ClaimedJob, released: boolean): void {
    if (!released) {
      this.reportLeaseLost(job);
      return;
    }
    this.report({
      action: 'job_released',
      kind: job.kind,
      attempt: job.attempt,
    });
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
    leaseExpiresAt: number,
  ): HeldLease {
    let expiresAt = leaseExpiresAt;
    let lost = false;
    let renewing = false;
    const isHeld = (): boolean =>
      !lost && this.clock.now().getTime() < expiresAt;
    const lose = (): void => {
      lost = true;
      clearInterval(heartbeat);
      interruption.abort('lease_lost');
    };
    const renew = async (): Promise<void> => {
      if (renewing) return;
      renewing = true;
      const next = this.leaseExpiry();
      try {
        if (await this.queue.renew(job, this.options.leaseMs)) expiresAt = next;
        else lose();
      } catch {
        // The next beat tries again while the lease lasts.
      } finally {
        renewing = false;
      }
    };
    const heartbeat = setInterval((): void => {
      if (isHeld()) void renew();
      else lose();
    }, this.options.leaseMs / 3);
    return {
      isHeld,
      stop: (): void => {
        clearInterval(heartbeat);
      },
    };
  }
}

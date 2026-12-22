import { randomUUID } from 'node:crypto';

import {
  defineJob,
  JobFailedError,
  jobIdentifier,
  type ClaimedJob,
  type JobConsumer,
  type RecoveredJob,
} from '@seshat/application';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkerJobRunner } from '../job-runner.js';
import { JobHandlerRegistry, type JobHandler } from './job-handler-registry.js';
import {
  JobWorker,
  type JobWorkerEvent,
  type JobWorkerOptions,
} from './job-worker.js';

const options: JobWorkerOptions = {
  pollIntervalMs: 1_000,
  leaseMs: 30_000,
  drainMs: 10_000,
  abortGraceMs: 2_000,
};
const start = new Date('2026-12-22T10:00:00.000Z');
const recordId = '11111111-1111-4111-8111-111111111111';
const fields = { recordId: jobIdentifier() };
const synthetic = defineJob({
  kind: 'synthetic.run',
  fields,
  maxAttempts: 3,
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000,
  timeoutMs: 100_000,
});

/** Queue double: hands out the given jobs and records each outcome. */
class FakeQueue implements JobConsumer {
  public readonly pending: ClaimedJob[] = [];
  public readonly outcomes: unknown[][] = [];
  public recovered: readonly RecoveredJob[] = [];
  public claims = 0;
  public claimFailures = 0;
  public held = true;
  public renewals = 0;
  public renewFails = false;

  public add(change: Partial<ClaimedJob> = {}): void {
    this.pending.push({
      jobId: randomUUID(),
      leaseToken: randomUUID(),
      kind: synthetic.kind,
      ownerId: null,
      payload: { recordId },
      correlationId: randomUUID(),
      attempt: 1,
      maxAttempts: 3,
      expiresAt: null,
      ...change,
    });
  }

  public recoverExpired(): Promise<readonly RecoveredJob[]> {
    const recovered = this.recovered;
    this.recovered = [];
    return Promise.resolve(recovered);
  }

  public claimNext(): Promise<ClaimedJob | null> {
    this.claims += 1;
    if (this.claimFailures > 0) {
      this.claimFailures -= 1;
      return Promise.reject(new Error('postgresql://user:secret-marker@host'));
    }
    return Promise.resolve(this.pending.shift() ?? null);
  }

  public renew(): Promise<boolean> {
    this.renewals += 1;
    if (this.renewFails) return Promise.reject(new Error('offline'));
    return Promise.resolve(this.held);
  }

  public complete(): Promise<boolean> {
    return this.record('complete');
  }

  public retryLater(
    _lease: unknown,
    _now: Date,
    failure: Readonly<{ errorCode: string; availableAt: Date }>,
  ): Promise<boolean> {
    return this.record('retry', failure.errorCode, failure.availableAt);
  }

  public bury(_lease: unknown, _now: Date, code: string): Promise<boolean> {
    return this.record('bury', code);
  }

  public release(): Promise<boolean> {
    return this.record('release');
  }

  private record(...outcome: unknown[]): Promise<boolean> {
    this.outcomes.push(outcome);
    return Promise.resolve(this.held);
  }
}

describe('JobWorker', () => {
  let queue: FakeQueue;
  let events: JobWorkerEvent[];
  let logs: unknown[];

  beforeEach((): void => {
    vi.useFakeTimers({ now: start });
    queue = new FakeQueue();
    events = [];
    logs = [];
  });

  afterEach((): void => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  function worker(handler?: JobHandler<typeof fields>): JobWorker {
    const registry = new JobHandlerRegistry();
    if (handler !== undefined) registry.register(synthetic, handler);
    return new JobWorker(
      queue,
      registry,
      { now: (): Date => new Date() },
      { generate: (): string => randomUUID() },
      new WorkerJobRunner((entry): void => {
        logs.push(entry);
      }),
      (event): void => {
        events.push(event);
      },
      options,
    );
  }

  /** Runs until aborted, then rejects like an abortable operation. */
  const untilAborted: JobHandler<typeof fields> = ({ signal }) =>
    new Promise((_resolve, reject): void => {
      signal.addEventListener('abort', (): void => {
        reject(new Error('aborted'));
      });
    });
  const ignoresAbort: JobHandler<typeof fields> = () =>
    new Promise((): void => undefined);

  it('runs the handler with a validated payload and completes the job', async () => {
    queue.add();
    const seen: unknown[] = [];
    await expect(
      worker(({ payload, attempt }) => {
        seen.push([payload, attempt]);
        return Promise.resolve();
      }).runOnce(),
    ).resolves.toBe(true);
    expect(seen).toEqual([[{ recordId }, 1]]);
    expect(queue.outcomes).toEqual([['complete']]);
    expect(logs).toMatchObject([{ action: 'job_completed' }]);
  });

  it('schedules a retry with backoff and leaks no error content', async () => {
    queue.add({ attempt: 2 });
    await worker(() =>
      Promise.reject(new Error('amount=987.65 secret-marker')),
    ).runOnce();
    expect(queue.outcomes).toEqual([
      ['retry', 'unexpected_error', new Date(start.getTime() + 2_000)],
    ]);
    expect(events).toEqual([
      {
        action: 'job_retry_scheduled',
        kind: 'synthetic.run',
        attempt: 2,
        errorCode: 'unexpected_error',
      },
    ]);
    expect(JSON.stringify([events, logs])).not.toMatch(/987|secret/u);
  });

  it.each([
    [{ attempt: 3 }, 'busy', true],
    [{}, 'busy', false],
  ])('buries exhausted or permanent failures %#', async (job, code, retry) => {
    queue.add(job);
    await worker(() =>
      Promise.reject(new JobFailedError(code, { retryable: retry })),
    ).runOnce();
    expect(queue.outcomes).toEqual([['bury', code]]);
    expect(events).toMatchObject([{ action: 'job_dead', errorCode: code }]);
  });

  it('buries an invalid stored payload without calling the handler', async () => {
    queue.add({ payload: { recordId, amount: '10.00' } });
    const handler = vi.fn(() => Promise.resolve());
    await worker(handler).runOnce();
    expect(handler).not.toHaveBeenCalled();
    expect(queue.outcomes).toEqual([['bury', 'invalid_payload']]);
  });

  it('reports recovered leases', async () => {
    queue.recovered = [
      {
        kind: 'synthetic.run',
        attempt: 1,
        dead: false,
        errorCode: 'lease_expired',
      },
      {
        kind: 'synthetic.run',
        attempt: 3,
        dead: true,
        errorCode: 'lease_expired',
      },
    ];
    await worker(() => Promise.resolve()).runOnce();
    expect(events.map(({ action }) => action)).toEqual([
      'job_lease_expired',
      'job_dead',
    ]);
  });

  it('renews the lease while a long handler runs', async () => {
    queue.add();
    const run = worker(
      () =>
        new Promise((resolve): void => {
          setTimeout(resolve, 45_000);
        }),
    ).runOnce();
    await vi.advanceTimersByTimeAsync(45_000);
    await run;
    expect(queue.renewals).toBe(4);
    expect(queue.outcomes).toEqual([['complete']]);
  });

  it('aborts the handler and stores nothing when the lease is lost', async () => {
    queue.add();
    queue.held = false;
    const run = worker(untilAborted).runOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    await run;
    expect(queue.outcomes).toEqual([]);
    expect(events).toMatchObject([{ action: 'job_lease_lost' }]);
  });

  it('gives up the lease when renewals fail until it expires', async () => {
    queue.add();
    queue.renewFails = true;
    const run = worker(untilAborted).runOnce();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(queue.outcomes).toEqual([]);
    expect(events).toMatchObject([{ action: 'job_lease_lost' }]);
  });

  it('reports a completion refused because the lease was lost', async () => {
    queue.add();
    queue.held = false;
    await worker(() => Promise.resolve()).runOnce();
    expect(events).toMatchObject([{ action: 'job_lease_lost' }]);
  });

  it.each([
    [untilAborted, 100_000, ['job_retry_scheduled']],
    [ignoresAbort, 102_000, ['job_abandoned', 'job_retry_scheduled']],
  ])('fails a timed out attempt %#', async (handler, elapsed, actions) => {
    queue.add();
    const run = worker(handler).runOnce();
    await vi.advanceTimersByTimeAsync(elapsed);
    await run;
    expect(queue.outcomes).toMatchObject([['retry', 'timed_out', {}]]);
    expect(events.map(({ action }) => action)).toEqual(actions);
  });

  it('aborts at the job deadline and never retries after it', async () => {
    queue.add({ expiresAt: new Date(start.getTime() + 15_000) });
    const run = worker(untilAborted).runOnce();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(queue.outcomes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(queue.outcomes).toEqual([['bury', 'deadline_exceeded']]);
  });

  it('polls, drains consecutive jobs and survives queue errors', async () => {
    queue.claimFailures = 1;
    queue.add();
    queue.add();
    const running = worker(() => Promise.resolve());
    running.start();
    running.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.claims).toBe(1);
    expect(events).toEqual([{ action: 'job_loop_error' }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(queue.outcomes).toEqual([['complete'], ['complete']]);
    await running.stop();
    const { claims } = queue;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queue.claims).toBe(claims);
  });

  it('does not poll without registered kinds', async () => {
    const idle = worker();
    idle.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queue.claims).toBe(0);
    await idle.stop();
  });

  it('waits for the current job on shutdown and claims no other', async () => {
    queue.add();
    queue.add();
    const running = worker(
      () =>
        new Promise((resolve): void => {
          setTimeout(resolve, 5_000);
        }),
    );
    running.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = running.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
    expect(queue.outcomes).toEqual([['complete']]);
    expect(queue.pending).toHaveLength(1);
  });

  it('releases a job interrupted by shutdown after the drain time', async () => {
    queue.add();
    const running = worker(untilAborted);
    running.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = running.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    await stopped;
    expect(queue.outcomes).toEqual([['release']]);
    expect(events).toMatchObject([{ action: 'job_released' }]);
  });

  it('leaves the lease of a handler that ignores shutdown to expire', async () => {
    queue.add();
    const running = worker(ignoresAbort);
    running.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = running.stop();
    await vi.advanceTimersByTimeAsync(12_000);
    await stopped;
    expect(queue.outcomes).toEqual([]);
    expect(events).toMatchObject([{ action: 'job_abandoned' }]);
  });

  it('refuses two handlers for the same kind', () => {
    const registry = new JobHandlerRegistry().register(synthetic, () =>
      Promise.resolve(),
    );
    expect(() => registry.register(synthetic, () => Promise.resolve())).toThrow(
      'already registered',
    );
  });
});

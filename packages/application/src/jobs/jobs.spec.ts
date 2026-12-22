import { describe, expect, it } from 'vitest';

import {
  defineJob,
  InvalidJobDefinitionError,
  InvalidJobPayloadError,
  jobBackoffMs,
  jobCode,
  jobIdentifier,
  parseJobPayload,
} from './job-definition.js';
import { InvalidJobRequestError, JobFactory } from './job-factory.js';
import { decideJobFailure, JobFailedError } from './job-failure.js';
import type { JobAdministration, JobRequeueResult } from './job-queue.js';
import {
  JobDeadlineExceededError,
  JobNotDeadError,
  JobNotFoundError,
  ListOwnedDeadJobsUseCase,
  PurgeFinishedJobsUseCase,
  RequeueOwnedDeadJobUseCase,
  SummarizeJobQueueUseCase,
} from './manage-jobs.js';

const now = new Date('2026-12-22T10:00:00.000Z');
const clock = { now: (): Date => now };
const batchId = '11111111-1111-4111-8111-111111111111';
const ownerId = '22222222-2222-4222-8222-222222222222';
const correlationId = '33333333-3333-4333-8333-333333333333';
const generated = '44444444-4444-4444-8444-444444444444';
const factory = new JobFactory(clock, { generate: (): string => generated });
const synthetic = defineJob({
  kind: 'synthetic.run',
  fields: { batchId: jobIdentifier(), format: jobCode('csv', 'json') },
  maxAttempts: 3,
  backoffBaseMs: 1_000,
  backoffMaxMs: 3_000,
});

describe('job definition', () => {
  it.each<Parameters<typeof defineJob>[0]>([
    { kind: 'Synthetic', fields: {} },
    { kind: 'synthetic.run', fields: { 'bad name': jobIdentifier() } },
    { kind: 'synthetic.run', fields: { note: jobCode('Free text 12,34') } },
    { kind: 'synthetic.run', fields: {}, maxAttempts: 0 },
    { kind: 'synthetic.run', fields: {}, maxAttempts: 21 },
    { kind: 'synthetic.run', fields: {}, timeoutMs: 0 },
    { kind: 'synthetic.run', fields: {}, timeoutMs: 86_400_001 },
    { kind: 'synthetic.run', fields: {}, deadlineMs: 0 },
    { kind: 'synthetic.run', fields: {}, timeoutMs: 7_000 },
    {
      kind: 'synthetic.run',
      fields: {},
      timeoutMs: 30_000,
      transactionTimeoutMs: 30_000,
    },
    { kind: 'synthetic.v2', fields: {} },
    { kind: 'synthetic.run.v0', fields: {} },
    {
      kind: 'synthetic.run',
      fields: {},
      backoffBaseMs: 2_000,
      backoffMaxMs: 1_000,
    },
  ])('rejects an invalid definition %#', (input) => {
    expect(() => defineJob(input)).toThrow(InvalidJobDefinitionError);
  });

  it('accepts a version suffix for a changed payload', () => {
    expect(defineJob({ kind: 'import.ocr.v2', fields: {} }).kind).toBe(
      'import.ocr.v2',
    );
  });

  it('accepts exactly the declared identifiers and codes', () => {
    const payload = { batchId, format: 'csv' };
    expect(parseJobPayload(synthetic, payload)).toEqual(payload);
  });

  it.each([
    null,
    [],
    'text',
    { batchId },
    { batchId, format: 'csv', amount: '10.00' },
    { batchId, amount: '10.00' },
    { batchId: 'person@example.test', format: 'csv' },
    { batchId: 1, format: 'csv' },
    { batchId, format: 'xml' },
  ])('rejects payload %# without echoing its content', (payload) => {
    let caught: unknown;
    try {
      parseJobPayload(synthetic, payload);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidJobPayloadError);
    expect(String(caught)).not.toMatch(/example|10\.00|xml/u);
  });

  it('doubles the delay per attempt up to the cap', () => {
    expect([1, 2, 3, 20].map((n) => jobBackoffMs(synthetic, n))).toEqual([
      1_000, 2_000, 3_000, 3_000,
    ]);
  });
});

describe('JobFactory', () => {
  const request = {
    payload: { batchId, format: 'csv' },
    ownerId,
    dedupe: ['batch', batchId, 'v1'],
  } as const;

  it('uses the injected clock and identifiers', () => {
    expect(factory.create(synthetic, { ...request, correlationId })).toEqual({
      id: generated,
      kind: 'synthetic.run',
      ownerId,
      payload: { batchId, format: 'csv' },
      dedupeKey: `batch:${batchId}:v1`,
      correlationId,
      maxAttempts: 3,
      availableAt: now,
      expiresAt: null,
      createdAt: now,
    });
  });

  it('counts the deadline from creation, not from the scheduled date', () => {
    const limited = defineJob({
      kind: 'synthetic.limited',
      fields: {},
      deadlineMs: 50 * 60 * 1000,
    });
    expect(
      factory.create(limited, {
        payload: {},
        ownerId,
        dedupe: ['limited'],
        availableAt: new Date('2026-12-22T10:30:00.000Z'),
      }).expiresAt,
    ).toEqual(new Date('2026-12-22T10:50:00.000Z'));
  });

  it('accepts a system job, a scheduled date and a civil date key', () => {
    const availableAt = new Date('2026-12-23T00:00:00.000Z');
    expect(
      factory.create(synthetic, {
        ...request,
        ownerId: null,
        availableAt,
        dedupe: ['daily', '2026-12-23'],
      }),
    ).toMatchObject({
      ownerId: null,
      availableAt,
      correlationId: generated,
      dedupeKey: 'daily:2026-12-23',
    });
  });

  it.each([
    { dedupe: ['person@example.test'] as const },
    { dedupe: ['123456'] as const },
    { dedupe: ['12.34'] as const },
    { dedupe: [''] as const },
    {
      dedupe: [
        'a',
        batchId,
        batchId,
        batchId,
        batchId,
        batchId,
        batchId,
      ] as const,
    },
    { ownerId: 'someone' },
    { correlationId: 'secret-token' },
    { availableAt: new Date(Number.NaN) },
  ])('rejects request %#', (change) => {
    expect(() => factory.create(synthetic, { ...request, ...change })).toThrow(
      InvalidJobRequestError,
    );
  });
});

describe('decideJobFailure', () => {
  const at = (
    attempt: number,
    expiresAt: Date | null = null,
  ): { attempt: number; maxAttempts: number; expiresAt: Date | null } => ({
    attempt,
    maxAttempts: 3,
    expiresAt,
  });

  it('is dead when the next attempt would start at the deadline', () => {
    const error = new JobFailedError('busy');
    const deadline = (ms: number): Date => new Date(now.getTime() + ms);
    expect(
      decideJobFailure(synthetic, at(1, deadline(1_000)), error, now),
    ).toEqual({ outcome: 'dead', errorCode: 'deadline_exceeded' });
    expect(
      decideJobFailure(synthetic, at(1, deadline(1_001)), error, now).outcome,
    ).toBe('retry');
  });

  it('delays a retry and hides unexpected messages behind a code', () => {
    expect(
      decideJobFailure(synthetic, at(2), new Error('SQL 987.65'), now),
    ).toEqual({
      outcome: 'retry',
      errorCode: 'unexpected_error',
      delayMs: 2_000,
    });
  });

  it('is dead after the last attempt, keeping the declared code', () => {
    expect(
      decideJobFailure(synthetic, at(3), new JobFailedError('busy'), now),
    ).toEqual({ outcome: 'dead', errorCode: 'busy' });
  });

  it('retries an invalid payload within the attempt limit', () => {
    const error = new InvalidJobPayloadError();
    expect(decideJobFailure(synthetic, at(1), error, now)).toEqual({
      outcome: 'retry',
      errorCode: 'invalid_payload',
      delayMs: 1_000,
    });
    expect(decideJobFailure(synthetic, at(3), error, now)).toEqual({
      outcome: 'dead',
      errorCode: 'invalid_payload',
    });
  });

  it('never retries a permanent failure', () => {
    expect(
      decideJobFailure(
        synthetic,
        at(1),
        new JobFailedError('gone', { retryable: false }),
        now,
      ),
    ).toEqual({ outcome: 'dead', errorCode: 'gone' });
  });

  it('replaces a code that looks like free text', () => {
    expect(new JobFailedError('Failed for a@b.test').code).toBe(
      'unexpected_error',
    );
  });
});

describe('job administration', () => {
  function administration(
    overrides: Partial<JobAdministration>,
  ): JobAdministration {
    const unexpected = (): never => {
      throw new Error('Unexpected call.');
    };
    return {
      listDeadForOwner: unexpected,
      requeueDeadForOwner: unexpected,
      summarize: unexpected,
      purgeFinished: unexpected,
      ...overrides,
    };
  }

  it.each<[JobRequeueResult, (new () => Error) | undefined]>([
    ['requeued', undefined],
    ['not_found', JobNotFoundError],
    ['not_dead', JobNotDeadError],
    ['expired', JobDeadlineExceededError],
  ])('maps the requeue result %s', async (result, error) => {
    const calls: unknown[] = [];
    const execution = new RequeueOwnedDeadJobUseCase(
      administration({
        requeueDeadForOwner: (...args): Promise<JobRequeueResult> => {
          calls.push(args);
          return Promise.resolve(result);
        },
      }),
      clock,
    ).execute({ jobId: batchId, ownerId });
    if (error === undefined) await expect(execution).resolves.toBeUndefined();
    else await expect(execution).rejects.toThrow(error);
    expect(calls).toEqual([[batchId, ownerId, now]]);
  });

  it('lists dead jobs of the owner only and summarizes at the current time', async () => {
    const calls: unknown[] = [];
    const jobs = administration({
      listDeadForOwner: (...args): Promise<[]> => {
        calls.push(args);
        return Promise.resolve([]);
      },
      summarize: (at): Promise<[]> => {
        calls.push(at);
        return Promise.resolve([]);
      },
    });
    await new ListOwnedDeadJobsUseCase(jobs).execute({ ownerId });
    await new SummarizeJobQueueUseCase(jobs, clock).execute();
    expect(calls).toEqual([[ownerId, 100], now]);
  });

  it('purges in batches after 7 days (succeeded) and 30 days (dead)', async () => {
    const results = [1000, 1000, 4];
    const cutoffs: unknown[] = [];
    await expect(
      new PurgeFinishedJobsUseCase(
        administration({
          purgeFinished: (cutoff): Promise<number> => {
            cutoffs.push(cutoff);
            return Promise.resolve(results.shift() ?? 0);
          },
        }),
        clock,
      ).execute(),
    ).resolves.toBe(2004);
    expect(cutoffs).toHaveLength(3);
    expect(cutoffs[0]).toEqual({
      succeededBefore: new Date('2026-12-15T10:00:00.000Z'),
      deadBefore: new Date('2026-11-22T10:00:00.000Z'),
    });
  });
});

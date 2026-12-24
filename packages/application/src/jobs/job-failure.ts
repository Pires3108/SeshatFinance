import {
  InvalidJobPayloadError,
  jobBackoffMs,
  type JobDefinition,
} from './job-definition.js';

const errorCodePattern = /^[a-z][a-z0-9_]{0,63}$/u;

/**
 * Failure a handler declares with a stable code. Any other error is stored
 * as `unexpected_error`: messages are never persisted or logged.
 */
export class JobFailedError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  public constructor(
    code: string,
    options: Readonly<{ retryable?: boolean }> = {},
  ) {
    super('The job attempt failed.');
    this.name = 'JobFailedError';
    this.code = errorCodePattern.test(code) ? code : 'unexpected_error';
    this.retryable = options.retryable ?? true;
  }
}

export type JobAbortCause = 'timeout' | 'deadline' | 'lease_lost' | 'shutdown';

/** Reason of the abort signal of a handler. Only a shutdown is no failure. */
export class JobAbortedError extends Error {
  public constructor(public readonly abortCause: JobAbortCause) {
    super('The job attempt was interrupted.');
    this.name = 'JobAbortedError';
  }
}

export type JobFailureDecision =
  | Readonly<{ outcome: 'retry'; errorCode: string; delayMs: number }>
  | Readonly<{ outcome: 'dead'; errorCode: string }>;

/** Decides between a bounded, delayed retry and the dead-letter state. */
export function decideJobFailure(
  definition: Pick<JobDefinition, 'backoffBaseMs' | 'backoffMaxMs'>,
  job: Readonly<{
    attempt: number;
    maxAttempts: number;
    expiresAt: Date | null;
  }>,
  error: unknown,
  now: Date,
): JobFailureDecision {
  let errorCode = 'unexpected_error';
  if (error instanceof JobFailedError) errorCode = error.code;
  // Retried: during a rolling deploy another worker may know the payload.
  if (error instanceof InvalidJobPayloadError) errorCode = 'invalid_payload';
  const retryable = !(error instanceof JobFailedError) || error.retryable;
  if (!retryable || job.attempt >= job.maxAttempts) {
    return { outcome: 'dead', errorCode };
  }
  const delayMs = jobBackoffMs(definition, job.attempt);
  if (
    job.expiresAt !== null &&
    now.getTime() + delayMs >= job.expiresAt.getTime()
  ) {
    return { outcome: 'dead', errorCode: 'deadline_exceeded' };
  }
  return { outcome: 'retry', errorCode, delayMs };
}

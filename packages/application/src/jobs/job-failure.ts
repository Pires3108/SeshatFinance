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

export type JobFailureDecision =
  | Readonly<{ outcome: 'retry'; errorCode: string; availableAt: Date }>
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
  if (error instanceof InvalidJobPayloadError) {
    return { outcome: 'dead', errorCode: 'invalid_payload' };
  }
  const errorCode =
    error instanceof JobFailedError ? error.code : 'unexpected_error';
  const retryable = !(error instanceof JobFailedError) || error.retryable;
  if (!retryable || job.attempt >= job.maxAttempts) {
    return { outcome: 'dead', errorCode };
  }
  const availableAt = new Date(
    now.getTime() + jobBackoffMs(definition, job.attempt),
  );
  if (job.expiresAt !== null && availableAt >= job.expiresAt) {
    return { outcome: 'dead', errorCode };
  }
  return { outcome: 'retry', errorCode, availableAt };
}

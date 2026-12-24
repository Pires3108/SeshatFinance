/** Value types a payload field may have: opaque identifiers and fixed codes. */
export type JobPayloadField =
  | Readonly<{ type: 'identifier' }>
  | Readonly<{ type: 'code'; values: readonly string[] }>;

export type JobPayloadFields = Readonly<Record<string, JobPayloadField>>;

export type JobPayload<Fields extends JobPayloadFields> = {
  readonly [Name in keyof Fields]: Fields[Name] extends Readonly<{
    type: 'code';
    values: readonly (infer Value extends string)[];
  }>
    ? Value
    : string;
};

export type JobDefinition<Fields extends JobPayloadFields = JobPayloadFields> =
  Readonly<{
    kind: string;
    fields: Fields;
    maxAttempts: number;
    backoffBaseMs: number;
    backoffMaxMs: number;
    /** Longest run before the worker aborts the handler and fails the attempt. */
    timeoutMs: number;
    /**
     * Longest database transaction of the handler, waiting time included. It
     * must be below `timeoutMs`, but that covers only a transaction opened at
     * the start. A handler that works first must check, right before opening
     * it, that this much time is left until `timeoutMs` and `expiresAt`.
     * Otherwise the abort can arrive while the transaction still commits.
     */
    transactionTimeoutMs: number;
    /**
     * Absolute life of a job, counted from its creation across every wait and
     * retry; null when it never expires.
     */
    deadlineMs: number | null;
  }>;

export const DEFAULT_JOB_MAX_ATTEMPTS = 5;
export const DEFAULT_JOB_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_JOB_BACKOFF_MAX_MS = 60 * 60 * 1000;
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60 * 1000;
/** Prisma defaults for an interactive transaction: 2 s waiting, 5 s running. */
export const DEFAULT_JOB_TRANSACTION_TIMEOUT_MS = 7_000;
export const MAX_JOB_ATTEMPTS = 20;
export const MAX_JOB_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** `import.ocr`, or `import.ocr.v2` after a payload change. */
const kindPattern = /^[a-z]+(?:\.[a-z]+(?:-[a-z]+)*)+(?:\.v[1-9]\d*)?$/u;
const codePattern = /^[a-z][a-z0-9_-]{0,63}$/u;
const fieldNamePattern = /^[a-z][A-Za-z0-9]{0,39}$/u;
const identifierPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class InvalidJobDefinitionError extends Error {
  public constructor() {
    super('The job definition is invalid.');
    this.name = 'InvalidJobDefinitionError';
  }
}

/** Never carries the rejected content, which may be sensitive. */
export class InvalidJobPayloadError extends Error {
  public constructor() {
    super('The job payload does not match its definition.');
    this.name = 'InvalidJobPayloadError';
  }
}

export function jobIdentifier(): Readonly<{ type: 'identifier' }> {
  return { type: 'identifier' };
}

export function jobCode<const Values extends readonly [string, ...string[]]>(
  ...values: Values
): Readonly<{ type: 'code'; values: Values }> {
  return { type: 'code', values };
}

export function isJobIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identifierPattern.test(value);
}

/**
 * Declares a job kind. Payload fields can only be identifiers (lowercase
 * UUIDs) or values of a fixed code list, so amounts, descriptions, tokens,
 * file content and e-mail addresses have no field to travel in (ADR-053).
 */
export function defineJob<const Fields extends JobPayloadFields>(
  input: Readonly<{ kind: string; fields: Fields }> &
    Partial<
      Pick<
        JobDefinition,
        | 'maxAttempts'
        | 'backoffBaseMs'
        | 'backoffMaxMs'
        | 'timeoutMs'
        | 'transactionTimeoutMs'
        | 'deadlineMs'
      >
    >,
): JobDefinition<Fields> {
  const definition: JobDefinition<Fields> = {
    kind: input.kind,
    fields: input.fields,
    maxAttempts: input.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
    backoffBaseMs: input.backoffBaseMs ?? DEFAULT_JOB_BACKOFF_BASE_MS,
    backoffMaxMs: input.backoffMaxMs ?? DEFAULT_JOB_BACKOFF_MAX_MS,
    timeoutMs: input.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
    transactionTimeoutMs:
      input.transactionTimeoutMs ?? DEFAULT_JOB_TRANSACTION_TIMEOUT_MS,
    deadlineMs: input.deadlineMs ?? null,
  };
  const durations = [
    definition.backoffBaseMs,
    definition.backoffMaxMs,
    definition.timeoutMs,
    definition.transactionTimeoutMs,
    definition.deadlineMs ?? 1,
  ];
  const valid =
    definition.kind.length <= 64 &&
    kindPattern.test(definition.kind) &&
    Number.isInteger(definition.maxAttempts) &&
    definition.maxAttempts >= 1 &&
    definition.maxAttempts <= MAX_JOB_ATTEMPTS &&
    durations.every((value) => Number.isInteger(value) && value > 0) &&
    definition.backoffMaxMs >= definition.backoffBaseMs &&
    definition.timeoutMs <= MAX_JOB_TIMEOUT_MS &&
    definition.timeoutMs > definition.transactionTimeoutMs &&
    Object.keys(definition.fields).length <= 10 &&
    Object.entries<JobPayloadField>(definition.fields).every(
      ([name, field]) =>
        fieldNamePattern.test(name) &&
        (field.type === 'identifier' ||
          (field.values.length > 0 &&
            field.values.every((value) => codePattern.test(value)))),
    );
  if (!valid) throw new InvalidJobDefinitionError();
  return definition;
}

/** Validates an untrusted payload: exactly the declared fields, no extras. */
export function parseJobPayload<Fields extends JobPayloadFields>(
  definition: JobDefinition<Fields>,
  value: unknown,
): JobPayload<Fields> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidJobPayloadError();
  }
  const input = value as Readonly<Record<string, unknown>>;
  const fields = Object.entries<JobPayloadField>(definition.fields);
  if (Object.keys(input).length !== fields.length) {
    throw new InvalidJobPayloadError();
  }
  const payload: Record<string, string> = {};
  for (const [name, field] of fields) {
    const content = Object.hasOwn(input, name) ? input[name] : undefined;
    const accepted =
      field.type === 'identifier'
        ? isJobIdentifier(content)
        : typeof content === 'string' && field.values.includes(content);
    if (!accepted) throw new InvalidJobPayloadError();
    payload[name] = content as string;
  }
  return payload as JobPayload<Fields>;
}

/** Exponential delay after the given failed attempt (1-based), capped. */
export function jobBackoffMs(
  definition: Pick<JobDefinition, 'backoffBaseMs' | 'backoffMaxMs'>,
  attempt: number,
): number {
  return Math.min(
    definition.backoffBaseMs * 2 ** Math.max(0, attempt - 1),
    definition.backoffMaxMs,
  );
}

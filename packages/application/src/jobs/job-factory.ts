import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  isJobIdentifier,
  parseJobPayload,
  type JobDefinition,
  type JobPayload,
  type JobPayloadFields,
} from './job-definition.js';
import type { NewJob } from './job-queue.js';

export const MAX_JOB_DEDUPE_KEY_LENGTH = 200;

const dedupeSegmentPattern =
  /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z][a-z-]{0,39}|\d{4}-\d{2}-\d{2}|v\d{1,10})$/u;

/** The owner, correlation id, date or dedupe key of a job is invalid. */
export class InvalidJobRequestError extends Error {
  public constructor() {
    super('The job request is invalid.');
    this.name = 'InvalidJobRequestError';
  }
}

export type JobRequest<Fields extends JobPayloadFields> = Readonly<{
  payload: JobPayload<Fields>;
  ownerId: string | null;
  /**
   * Parts that identify the effect: UUIDs, kebab-case codes, civil dates
   * (yyyy-mm-dd) or versions (v1). Never personal or financial content.
   */
  dedupe: readonly [string, ...string[]];
  /** Correlation id of the originating request; a new one when omitted. */
  correlationId?: string;
  /** Earliest execution; immediately when omitted. */
  availableAt?: Date;
}>;

/** Builds validated jobs with injected time and identifiers. */
export class JobFactory {
  public constructor(
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public create<Fields extends JobPayloadFields>(
    definition: JobDefinition<Fields>,
    request: JobRequest<Fields>,
  ): NewJob {
    const payload = parseJobPayload(definition, request.payload);
    const createdAt = this.clock.now();
    const availableAt = request.availableAt ?? createdAt;
    const correlationId = request.correlationId ?? this.identifiers.generate();
    const dedupeKey = request.dedupe.join(':');
    if (
      (request.ownerId !== null && !isJobIdentifier(request.ownerId)) ||
      !isJobIdentifier(correlationId) ||
      Number.isNaN(availableAt.getTime()) ||
      dedupeKey.length > MAX_JOB_DEDUPE_KEY_LENGTH ||
      !request.dedupe.every((segment) => dedupeSegmentPattern.test(segment))
    ) {
      throw new InvalidJobRequestError();
    }
    const job: Omit<NewJob, keyof NewJob & symbol> = {
      id: this.identifiers.generate(),
      kind: definition.kind,
      ownerId: request.ownerId,
      payload,
      dedupeKey,
      correlationId,
      maxAttempts: definition.maxAttempts,
      availableAt,
      expiresAt:
        definition.deadlineMs === null
          ? null
          : new Date(createdAt.getTime() + definition.deadlineMs),
      createdAt,
    };
    return job as NewJob;
  }
}

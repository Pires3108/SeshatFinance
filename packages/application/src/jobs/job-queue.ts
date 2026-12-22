declare const validatedJob: unique symbol;

/** Validated job ready to be stored; only JobFactory creates it. */
export type NewJob = Readonly<{
  id: string;
  kind: string;
  /** Holder on whose behalf the job runs; null for system jobs. */
  ownerId: string | null;
  payload: Readonly<Record<string, string>>;
  dedupeKey: string;
  correlationId: string;
  maxAttempts: number;
  availableAt: Date;
  /** After this instant the job never runs again; null for no deadline. */
  expiresAt: Date | null;
  createdAt: Date;
  readonly [validatedJob]: true;
}>;

export type EnqueuedJob = Readonly<{
  jobId: string;
  /** False when the same job had already been enqueued. */
  created: boolean;
}>;

/** The dedupe key already belongs to a job with another owner or payload. */
export class JobDedupeConflictError extends Error {
  public constructor() {
    super('The job dedupe key belongs to a different job.');
    this.name = 'JobDedupeConflictError';
  }
}

export interface JobProducer {
  /**
   * Stores the job, or returns the existing one with the same kind and
   * dedupe key while it is retained. Throws JobDedupeConflictError when that
   * job has another owner or payload.
   */
  enqueue(job: NewJob): Promise<EnqueuedJob>;
}

/** Proof of ownership of one attempt; a new claim always has a new token. */
export type JobLease = Readonly<{ jobId: string; leaseToken: string }>;

export type ClaimedJob = JobLease &
  Readonly<{
    kind: string;
    ownerId: string | null;
    /** Untrusted until parsed against the job definition. */
    payload: unknown;
    correlationId: string;
    /** 1-based number of the current attempt. */
    attempt: number;
    maxAttempts: number;
    expiresAt: Date | null;
  }>;

export type RecoveredJob = Readonly<{
  kind: string;
  attempt: number;
  dead: boolean;
  errorCode: 'lease_expired' | 'deadline_exceeded';
}>;

/**
 * Worker side. Every write that takes a lease returns false, without
 * changing anything, when the lease expired or belongs to another claim.
 * The queue measures leases and delays with its own clock, the same for all
 * workers, so callers pass durations instead of instants.
 */
export interface JobConsumer {
  /**
   * Returns jobs whose lease expired to the queue, or to dead when their
   * attempts or deadline are exhausted. Also buries waiting jobs past their
   * deadline.
   */
  recoverExpired(): Promise<readonly RecoveredJob[]>;
  claimNext(
    claim: Readonly<{
      kinds: readonly string[];
      leaseToken: string;
      leaseMs: number;
    }>,
  ): Promise<ClaimedJob | null>;
  renew(lease: JobLease, leaseMs: number): Promise<boolean>;
  complete(lease: JobLease): Promise<boolean>;
  retryLater(
    lease: JobLease,
    failure: Readonly<{ errorCode: string; delayMs: number }>,
  ): Promise<boolean>;
  bury(lease: JobLease, errorCode: string): Promise<boolean>;
  /** Gives back an interrupted attempt without counting it. */
  release(lease: JobLease): Promise<boolean>;
}

export type DeadJob = Readonly<{
  id: string;
  kind: string;
  attempts: number;
  errorCode: string;
  requeueCount: number;
  createdAt: Date;
  deadAt: Date;
}>;

export type JobQueueSummary = Readonly<{
  kind: string;
  pending: number;
  running: number;
  dead: number;
  /** Oldest pending job already due, to measure queue delay. */
  oldestDueAt: Date | null;
}>;

export type JobRequeueResult =
  'requeued' | 'not_found' | 'not_dead' | 'expired';

export interface JobAdministration {
  listDeadForOwner(ownerId: string, limit: number): Promise<readonly DeadJob[]>;
  /** Atomically moves a dead job of this owner back to pending. */
  requeueDeadForOwner(
    jobId: string,
    ownerId: string,
    now: Date,
  ): Promise<JobRequeueResult>;
  summarize(now: Date): Promise<readonly JobQueueSummary[]>;
  /** Deletes at most `limit` finished jobs and returns how many. */
  purgeFinished(
    cutoff: Readonly<{ succeededBefore: Date; deadBefore: Date }>,
    limit: number,
  ): Promise<number>;
}

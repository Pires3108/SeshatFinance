import type { JobQueueSummary } from '@seshat/application';

export type JobQueueReport = Readonly<{
  action: 'job_queue_summary';
  kind: string;
  pending: number;
  running: number;
  dead: number;
  /** Queue delay: age of the oldest job already due, or null. */
  oldestDueAgeMs: number | null;
}>;

/** Kinds and counters only, safe to log. */
export function reportJobQueue(
  summary: readonly JobQueueSummary[],
  now: Date,
): readonly JobQueueReport[] {
  return summary.map(({ kind, pending, running, dead, oldestDueAt }) => ({
    action: 'job_queue_summary',
    kind,
    pending,
    running,
    dead,
    oldestDueAgeMs:
      oldestDueAt === null
        ? null
        : Math.max(0, now.getTime() - oldestDueAt.getTime()),
  }));
}

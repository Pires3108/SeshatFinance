/**
 * An optional occurrence leaves the active list 48 elapsed hours after its
 * due instant (ADR-045). Elapsed time, not civil days: across a DST change
 * it is still 48 real hours.
 */
export const OPTIONAL_EXPIRY_MS = 48 * 60 * 60 * 1000;

/**
 * At 14 elapsed days the worker persists the archived state of an optional
 * future event (US-063). Exported here so the boundary has one definition.
 */
export const OPTIONAL_ARCHIVE_PERSIST_MS = 14 * 24 * 60 * 60 * 1000;

export const forecastDueStatuses = [
  'upcoming',
  'overdue',
  'expired',
  'undated',
] as const;

/**
 * Read-time status of an expected event:
 * - `undated`: no due date; it never expires by time.
 * - `upcoming`: `now` is before the due instant.
 * - `overdue`: past due and still pending in the active list. A mandatory
 *   one stays here until the holder resolves it (INV-024); an optional one
 *   only until 48 h after the due instant.
 * - `expired`: optional and `now >= due + 48 h`. It leaves the active list
 *   and is listed among the archived at read time, even while its stored
 *   lifecycle is still `active` (the worker persists the archive at 14
 *   days, US-063). Restoring it is refused; rescheduling reactivates it.
 */
export type ForecastDueStatus = (typeof forecastDueStatuses)[number];

export function classifyDue(
  input: Readonly<{
    mandatory: boolean;
    dueInstant: Date | null;
    now: Date;
  }>,
): ForecastDueStatus {
  if (input.dueInstant === null) return 'undated';
  const now = input.now.getTime();
  const due = input.dueInstant.getTime();
  if (Number.isNaN(now) || Number.isNaN(due)) {
    throw new RangeError('Valid instants are required.');
  }
  if (now < due) return 'upcoming';
  if (input.mandatory) return 'overdue';
  return now >= due + OPTIONAL_EXPIRY_MS ? 'expired' : 'overdue';
}

/** Whether the worker must persist the archive of an optional event (US-063). */
export function isArchiveDue(
  input: Readonly<{
    mandatory: boolean;
    dueInstant: Date | null;
    now: Date;
  }>,
): boolean {
  return (
    !input.mandatory &&
    input.dueInstant !== null &&
    input.now.getTime() >=
      input.dueInstant.getTime() + OPTIONAL_ARCHIVE_PERSIST_MS
  );
}

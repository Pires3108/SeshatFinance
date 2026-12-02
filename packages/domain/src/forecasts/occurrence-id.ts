import { CivilDate } from '../calendar/civil-date.js';

/**
 * The stable, opaque identity of a projected occurrence (ADR-045).
 *
 * - Recurrence: `r.{ruleId}.{ruleVersion}.{yyyy-mm-dd}`, so reprocessing the
 *   same rule version yields the same id for the same civil date.
 * - Future event (US-061): `e.{eventId}`.
 *
 * Ids are canonical: source ids are lowercase UUIDs, the version has no
 * leading zero and the date is an existing ISO civil date, so decoding and
 * re-encoding returns the same string. Only lowercase hex, digits, `-` and
 * `.` appear, so the id is safe in a URL path segment without encoding.
 * Clients must treat it as opaque.
 */
export type OccurrenceIdParts =
  | Readonly<{
      source: 'recurrence';
      ruleId: string;
      ruleVersion: number;
      scheduledOn: CivilDate;
    }>
  | Readonly<{ source: 'event'; eventId: string }>;

export const MAX_OCCURRENCE_ID_LENGTH = 128;
const SOURCE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const VERSION = /^[1-9]\d{0,8}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export class InvalidOccurrenceIdError extends Error {
  public constructor() {
    super('The occurrence id is not valid.');
    this.name = 'InvalidOccurrenceIdError';
  }
}

export function encodeRecurrenceOccurrenceId(
  ruleId: string,
  ruleVersion: number,
  scheduledOn: CivilDate,
): string {
  if (
    typeof ruleId !== 'string' ||
    !SOURCE_ID.test(ruleId) ||
    !Number.isSafeInteger(ruleVersion) ||
    !VERSION.test(String(ruleVersion))
  ) {
    throw new InvalidOccurrenceIdError();
  }
  return `r.${ruleId}.${String(ruleVersion)}.${scheduledOn.toString()}`;
}

export function encodeEventOccurrenceId(eventId: string): string {
  if (typeof eventId !== 'string' || !SOURCE_ID.test(eventId)) {
    throw new InvalidOccurrenceIdError();
  }
  return `e.${eventId}`;
}

/** Parses an id produced by the encoders; anything else is rejected. */
export function decodeOccurrenceId(value: string): OccurrenceIdParts {
  if (typeof value !== 'string' || value.length > MAX_OCCURRENCE_ID_LENGTH) {
    throw new InvalidOccurrenceIdError();
  }
  const parts = value.split('.');
  if (parts[0] === 'e' && parts.length === 2) {
    const eventId = parts[1] ?? '';
    if (!SOURCE_ID.test(eventId)) throw new InvalidOccurrenceIdError();
    return { eventId, source: 'event' };
  }
  if (parts[0] !== 'r' || parts.length !== 4) {
    throw new InvalidOccurrenceIdError();
  }
  const [, ruleId = '', version = '', date = ''] = parts;
  if (!SOURCE_ID.test(ruleId) || !VERSION.test(version) || !DATE.test(date)) {
    throw new InvalidOccurrenceIdError();
  }
  let scheduledOn: CivilDate;
  try {
    scheduledOn = CivilDate.parse(date);
  } catch {
    throw new InvalidOccurrenceIdError();
  }
  if (scheduledOn.toString() !== date) throw new InvalidOccurrenceIdError();
  return {
    ruleId,
    ruleVersion: Number(version),
    scheduledOn,
    source: 'recurrence',
  };
}

/**
 * Identity of an occurrence for resolutions (ADR-045, US-062): each civil
 * date of a rule belongs to exactly one version, so a recurrence occurrence
 * is resolved by rule + date, whatever version owns the date now. A revise,
 * pause or resume from today moves a date to a new version without making
 * a resolved date pending again. An event is its own key.
 *
 * Keys look like `r.{ruleId}.{yyyy-mm-dd}` and `e.{eventId}`; they are
 * internal and never sent to clients.
 */
export function occurrenceResolutionKey(parts: OccurrenceIdParts): string {
  return parts.source === 'event'
    ? eventResolutionKey(parts.eventId)
    : recurrenceResolutionKey(parts.ruleId, parts.scheduledOn);
}

/** The resolution key of a rule date, whatever version owns it. */
export function recurrenceResolutionKey(
  ruleId: string,
  scheduledOn: CivilDate,
): string {
  return `r.${ruleId}.${scheduledOn.toString()}`;
}

/** The resolution key of a future event. */
export function eventResolutionKey(eventId: string): string {
  return `e.${eventId}`;
}

/** The resolution key of an encoded occurrence id. */
export function resolutionKeyOfOccurrenceId(occurrenceId: string): string {
  return occurrenceResolutionKey(decodeOccurrenceId(occurrenceId));
}

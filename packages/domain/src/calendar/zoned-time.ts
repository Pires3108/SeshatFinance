import { CivilDate } from './civil-date.js';

export class InvalidTimeZoneError extends Error {
  public constructor() {
    super('An IANA time zone is required.');
    this.name = 'InvalidTimeZoneError';
  }
}

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

type LocalParts = Readonly<{
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}>;

/** Civil date of an instant in an explicit IANA zone (ADR-034). */
export function civilDateAt(instant: Date, timeZone: string): CivilDate {
  const local = localParts(validInstant(instant).getTime(), timeZone);
  return CivilDate.of(local.year, local.month, local.day);
}

/**
 * First instant whose civil date in the zone is `date` (DST-safe). Usually
 * local midnight; when midnight does not exist (a spring-forward gap at
 * 00:00) it is the instant the clock jumps to, and when midnight repeats it
 * is the first one. The result is exact to the second.
 */
export function startOfCivilDay(date: CivilDate, timeZone: string): Date {
  const guess = Date.UTC(date.year, date.month - 1, date.day);
  const offsets = new Set(
    [guess - DAY_MS, guess, guess + DAY_MS].map((at) => offsetAt(at, timeZone)),
  );
  let start: number | null = null;
  for (const offset of offsets) {
    const candidate = guess - offset;
    if (
      sameDate(localParts(candidate, timeZone), date) &&
      !sameDate(localParts(candidate - 1000, timeZone), date) &&
      (start === null || candidate < start)
    ) {
      start = candidate;
    }
  }
  if (start === null) {
    throw new RangeError('The civil day has no start in this time zone.');
  }
  return new Date(start);
}

/** Milliseconds to add to UTC to read the wall clock of the zone. */
function offsetAt(at: number, timeZone: string): number {
  const seconds = Math.floor(at / 1000) * 1000;
  const local = localParts(seconds, timeZone);
  return (
    Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
    ) - seconds
  );
}

function sameDate(local: LocalParts, date: CivilDate): boolean {
  return (
    local.year === date.year &&
    local.month === date.month &&
    local.day === date.day
  );
}

function localParts(at: number, timeZone: string): LocalParts {
  const parts = formatter(timeZone).formatToParts(new Date(at));
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return {
    day: part('day'),
    // Some runtimes print midnight as 24 with hourCycle h23 unsupported.
    hour: part('hour') % 24,
    minute: part('minute'),
    month: part('month'),
    second: part('second'),
    year: part('year'),
  };
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  if (
    typeof timeZone !== 'string' ||
    timeZone.trim() === '' ||
    /^[+-]/u.test(timeZone)
  ) {
    throw new InvalidTimeZoneError();
  }
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;
  let created: Intl.DateTimeFormat;
  try {
    created = new Intl.DateTimeFormat('en-US', {
      calendar: 'iso8601',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      minute: '2-digit',
      month: '2-digit',
      numberingSystem: 'latn',
      second: '2-digit',
      timeZone,
      year: 'numeric',
    });
  } catch {
    throw new InvalidTimeZoneError();
  }
  if (formatters.size >= 64) formatters.clear();
  formatters.set(timeZone, created);
  return created;
}

function validInstant(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new RangeError('A valid instant is required.');
  }
  return value;
}

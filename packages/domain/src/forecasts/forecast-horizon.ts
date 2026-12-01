import type { CivilDate } from '../calendar/civil-date.js';

/** Projection horizon in months (ADR-045): `[today, today + 12 months)`. */
export const FORECAST_HORIZON_MONTHS = 12;

/** Half-open civil-date window `[from, toExclusive)`. */
export type ForecastWindow = Readonly<{
  from: CivilDate;
  toExclusive: CivilDate;
}>;

export type ForecastWindowProblem =
  'empty' | 'before-horizon' | 'beyond-horizon';

export class InvalidForecastWindowError extends Error {
  public constructor(public readonly problem: ForecastWindowProblem) {
    super(messageOf(problem));
    this.name = 'InvalidForecastWindowError';
  }
}

/**
 * The horizon from the holder's civil today: it ends 12 months later on the
 * same day, or on the last valid day of that month (29/02/2028 → 28/02/2029),
 * exclusive.
 */
export function forecastHorizon(today: CivilDate): ForecastWindow {
  return {
    from: today,
    toExclusive: today.addMonthsClamped(FORECAST_HORIZON_MONTHS, today.day),
  };
}

/**
 * A query window must be non-empty and inside the horizon: `from` not before
 * today and `toExclusive` not after the horizon end. The overdue pending list
 * (US-063) is a separate query and never goes through here.
 */
export function assertWithinHorizon(
  window: ForecastWindow,
  horizon: ForecastWindow,
): void {
  if (window.from.compare(window.toExclusive) >= 0) {
    throw new InvalidForecastWindowError('empty');
  }
  if (window.from.compare(horizon.from) < 0) {
    throw new InvalidForecastWindowError('before-horizon');
  }
  if (window.toExclusive.compare(horizon.toExclusive) > 0) {
    throw new InvalidForecastWindowError('beyond-horizon');
  }
}

function messageOf(problem: ForecastWindowProblem): string {
  switch (problem) {
    case 'empty':
      return 'The start of the window must precede its end.';
    case 'before-horizon':
      return 'The window cannot start before today.';
    case 'beyond-horizon':
      return 'The window cannot end after the 12-month horizon.';
  }
}

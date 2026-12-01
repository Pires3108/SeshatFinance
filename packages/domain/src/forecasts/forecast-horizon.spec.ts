import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import {
  assertWithinHorizon,
  forecastHorizon,
  InvalidForecastWindowError,
} from './forecast-horizon.js';

const d = (value: string): CivilDate => CivilDate.parse(value);

function window(
  from: string,
  to: string,
): { from: CivilDate; toExclusive: CivilDate } {
  return { from: d(from), toExclusive: d(to) };
}

describe('forecast horizon (ADR-045)', () => {
  it('spans [today, today + 12 months)', () => {
    const horizon = forecastHorizon(d('2026-11-30'));
    expect(horizon.from.toString()).toBe('2026-11-30');
    expect(horizon.toExclusive.toString()).toBe('2027-11-30');
  });

  it('ends on the last valid day when today is 29/02', () => {
    expect(forecastHorizon(d('2028-02-29')).toExclusive.toString()).toBe(
      '2029-02-28',
    );
  });

  it('keeps the 31st when the target month has it', () => {
    expect(forecastHorizon(d('2027-01-31')).toExclusive.toString()).toBe(
      '2028-01-31',
    );
  });

  it('accepts the full horizon and any window inside it', () => {
    const horizon = forecastHorizon(d('2026-11-30'));
    expect(() => {
      assertWithinHorizon(window('2026-11-30', '2027-11-30'), horizon);
    }).not.toThrow();
    expect(() => {
      assertWithinHorizon(window('2027-03-01', '2027-04-01'), horizon);
    }).not.toThrow();
  });

  it('refuses an end one day after the horizon end', () => {
    const horizon = forecastHorizon(d('2026-11-30'));
    expect(() => {
      assertWithinHorizon(window('2026-11-30', '2027-12-01'), horizon);
    }).toThrow(new InvalidForecastWindowError('beyond-horizon'));
  });

  it('refuses a start before today and an empty or inverted window', () => {
    const horizon = forecastHorizon(d('2026-11-30'));
    expect(() => {
      assertWithinHorizon(window('2026-11-29', '2026-12-30'), horizon);
    }).toThrow(new InvalidForecastWindowError('before-horizon'));
    expect(() => {
      assertWithinHorizon(window('2026-12-10', '2026-12-10'), horizon);
    }).toThrow(new InvalidForecastWindowError('empty'));
    expect(() => {
      assertWithinHorizon(window('2026-12-11', '2026-12-10'), horizon);
    }).toThrow(new InvalidForecastWindowError('empty'));
  });
});

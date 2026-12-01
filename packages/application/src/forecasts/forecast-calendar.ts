import {
  CivilDate,
  DEFAULT_RECURRENCE_TIME_ZONE,
  forecastHorizon,
  type ForecastWindow,
} from '@seshat/domain';

import { readCivilDate } from '../ports/civil-date.js';
import type { Clock } from '../ports/clock.js';
import type { UserProfileRepository } from '../users/update-own-user-profile.js';

export { FORECAST_HORIZON_MONTHS } from '@seshat/domain';

/** `[today, today + 12 months)` in the holder zone (ADR-045). */
export type ForecastHorizon = ForecastWindow;

/**
 * Civil "today" for forecasts in the holder's IANA zone (RII-012, ADR-034),
 * with an injected clock. Defaults to America/Sao_Paulo.
 */
export class ForecastCalendar {
  public constructor(
    private readonly profiles: Pick<UserProfileRepository, 'findById'>,
    private readonly clock: Clock,
  ) {}

  public async timeZoneOf(ownerId: string): Promise<string> {
    const profile = await this.profiles.findById(ownerId);
    return profile?.timeZone ?? DEFAULT_RECURRENCE_TIME_ZONE;
  }

  public async today(ownerId: string): Promise<CivilDate> {
    return this.todayIn(await this.timeZoneOf(ownerId));
  }

  public todayIn(timeZone: string): CivilDate {
    return CivilDate.parse(readCivilDate(this.clock, timeZone));
  }

  /** The horizon ends 12 months later with the last valid day (29/02 → 28/02). */
  public async horizon(ownerId: string): Promise<ForecastHorizon> {
    return forecastHorizon(await this.today(ownerId));
  }
}

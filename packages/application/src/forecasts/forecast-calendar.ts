import { CivilDate, DEFAULT_RECURRENCE_TIME_ZONE } from '@seshat/domain';

import { readCivilDate } from '../ports/civil-date.js';
import type { Clock } from '../ports/clock.js';
import type { UserProfileRepository } from '../users/update-own-user-profile.js';

/** Projection horizon in months (ADR-045): `[today, today + 12 months)`. */
export const FORECAST_HORIZON_MONTHS = 12;

export type ForecastHorizon = Readonly<{
  from: CivilDate;
  toExclusive: CivilDate;
}>;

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
    const from = await this.today(ownerId);
    return {
      from,
      toExclusive: from.addMonthsClamped(FORECAST_HORIZON_MONTHS, from.day),
    };
  }
}

import {
  CivilDate,
  forecastHorizon,
  occurrencesOf,
  RecurrenceRule,
  type ForecastWindow,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { ForecastCalendar } from './forecast-calendar.js';
import {
  toRecurrenceTerms,
  type RecurrenceTermsInput,
} from './manage-recurrence-rule.js';

/** How many dates the preview of an unsaved rule shows. */
export const RECURRENCE_PREVIEW_LIMIT = 12;
const PREVIEW_RULE_ID = 'preview';

export type PreviewRecurrenceOccurrencesCommand = RecurrenceTermsInput &
  Readonly<{ actorId: string; startOn: string }>;

export type RecurrenceOccurrencesPreview = Readonly<{
  occurrences: readonly CivilDate[];
  horizon: ForecastWindow;
}>;

/**
 * The next dates of an unsaved rule draft within the horizon, with the same
 * domain validation as creation, so the interface never duplicates the
 * schedule logic. It reads nothing but the holder zone and writes nothing.
 * Referenced accounts and classifications are checked only on creation.
 */
export class PreviewRecurrenceOccurrencesUseCase {
  public constructor(
    private readonly calendar: Pick<ForecastCalendar, 'timeZoneOf' | 'todayIn'>,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: PreviewRecurrenceOccurrencesCommand,
  ): Promise<RecurrenceOccurrencesPreview> {
    const timeZone = await this.calendar.timeZoneOf(command.actorId);
    const rule = RecurrenceRule.create({
      createdAt: this.clock.now(),
      id: PREVIEW_RULE_ID,
      ownerId: command.actorId,
      startOn: CivilDate.parse(command.startOn),
      terms: toRecurrenceTerms(command),
      timeZone,
    });
    const horizon = forecastHorizon(this.calendar.todayIn(timeZone));
    return {
      horizon,
      occurrences: occurrencesOf(rule, horizon).slice(
        0,
        RECURRENCE_PREVIEW_LIMIT,
      ),
    };
  }
}

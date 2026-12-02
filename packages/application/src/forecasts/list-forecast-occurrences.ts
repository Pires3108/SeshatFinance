import {
  assertWithinHorizon,
  CivilDate,
  forecastTotals,
  ForecastWindowTooLargeError,
  MAX_PROJECTED_OCCURRENCES,
  orderProjectedOccurrences,
  projectOccurrences,
  type ForecastEvent,
  type ForecastTotal,
  type ForecastWindow,
  type ProjectedOccurrence,
  type RecurrenceRule,
  type ResolvedOccurrenceIds,
} from '@seshat/domain';

import type { RescheduledOccurrenceSource } from './decide-forecast-occurrence.js';
import type { ForecastCalendar } from './forecast-calendar.js';
import type { ResolvedOccurrenceReader } from './realize-forecast-occurrence.js';

/** Most rules one projection reads; more answers an explicit error. */
export const MAX_PROJECTION_RULES = 2000;

/** The holder has more rules in the window than one projection reads. */
export class ForecastSourceLimitError extends Error {
  public constructor(public readonly limit: number) {
    super(`More than ${String(limit)} rules overlap the window.`);
    this.name = 'ForecastSourceLimitError';
  }
}

/**
 * Owner-scoped read of the rules that can project into a window: active,
 * or ended on or after `window.from`, and started before
 * `window.toExclusive`. Never truncates: more than MAX_PROJECTION_RULES
 * throws ForecastSourceLimitError.
 */
export interface RecurrenceProjectionReader {
  listForProjection(
    ownerId: string,
    window: ForecastWindow,
  ): Promise<readonly RecurrenceRule[]>;
}

/**
 * A source of projected occurrences for one holder (ADR-045). Sprint 10 has
 * recurrences; US-061 adds future events. Sources only read: nothing is
 * materialized and no balance changes (INV-020).
 */
export interface ForecastSource {
  /**
   * Throws ForecastWindowTooLargeError beyond `limit` occurrences. Resolved
   * occurrences (US-062) are left out and do not count toward the limit.
   */
  occurrencesFor(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
    resolved?: ResolvedOccurrenceIds,
  ): Promise<readonly ProjectedOccurrence[]>;
}

/** Active and ended rules (ended up to their end date); trashed are excluded. */
export class RecurrenceForecastSource implements ForecastSource {
  public constructor(private readonly rules: RecurrenceProjectionReader) {}

  public async occurrencesFor(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
    resolved: ResolvedOccurrenceIds = new Set<string>(),
  ): Promise<readonly ProjectedOccurrence[]> {
    const rules = await this.rules.listForProjection(ownerId, window);
    if (rules.length > MAX_PROJECTION_RULES) {
      throw new ForecastSourceLimitError(MAX_PROJECTION_RULES);
    }
    return projectOccurrences(
      { recurrences: rules.filter((rule) => rule.isOwnedBy(ownerId)) },
      window,
      resolved,
      limit,
    );
  }
}

/**
 * Owner-scoped read of the active future events whose due date is inside
 * the window, at most `limit + 1` of them so the caller can tell an
 * oversized window apart (one event is one occurrence).
 */
export interface ForecastEventProjectionReader {
  listForProjection(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly ForecastEvent[]>;
}

/**
 * Active dated future events (US-061). Undated, archived and trashed events
 * are not in the dated projection. More than `limit` events throw
 * ForecastWindowTooLargeError, like any oversized window.
 */
export class EventForecastSource implements ForecastSource {
  public constructor(private readonly events: ForecastEventProjectionReader) {}

  public async occurrencesFor(
    ownerId: string,
    window: ForecastWindow,
    limit: number,
    resolved: ResolvedOccurrenceIds = new Set<string>(),
  ): Promise<readonly ProjectedOccurrence[]> {
    const events = await this.events.listForProjection(ownerId, window, limit);
    if (events.length > limit) throw new ForecastWindowTooLargeError(limit);
    return projectOccurrences(
      {
        events: events.filter((event) => event.isOwnedBy(ownerId)),
        recurrences: [],
      },
      window,
      resolved,
      limit,
    );
  }
}

export type ListForecastOccurrencesQuery = Readonly<{
  actorId: string;
  /** Inclusive civil date; defaults to today in the holder zone. */
  from?: string | undefined;
  /** Exclusive civil date; defaults to the horizon end. */
  to?: string | undefined;
}>;

export type ForecastOccurrencesView = Readonly<{
  window: ForecastWindow;
  horizon: ForecastWindow;
  occurrences: readonly ProjectedOccurrence[];
  totals: readonly ForecastTotal[];
}>;

/**
 * Lists the holder's projected occurrences in `[from, to)` within the
 * 12-month horizon (US-060). Computed on every read, deterministic, and
 * never written anywhere. A window with more than MAX_PROJECTED_OCCURRENCES
 * throws ForecastWindowTooLargeError instead of a truncated list.
 * Occurrences with an active resolution (confirmed, US-062) are not
 * projected: their declared transaction already counts. Discarded ones
 * (US-063) are not projected either; rescheduled ones are projected on
 * their new date with their original id.
 */
export class ListForecastOccurrencesUseCase {
  public constructor(
    private readonly sources: readonly ForecastSource[],
    private readonly calendar: Pick<ForecastCalendar, 'horizon'>,
    private readonly resolutions?: ResolvedOccurrenceReader,
    private readonly rescheduled?: Pick<
      RescheduledOccurrenceSource,
      'occurrencesFor'
    >,
  ) {}

  public async execute(
    query: ListForecastOccurrencesQuery,
  ): Promise<ForecastOccurrencesView> {
    const horizon = await this.calendar.horizon(query.actorId);
    const window: ForecastWindow = {
      from:
        query.from === undefined ? horizon.from : CivilDate.parse(query.from),
      toExclusive:
        query.to === undefined
          ? horizon.toExclusive
          : CivilDate.parse(query.to),
    };
    assertWithinHorizon(window, horizon);
    const resolved =
      (await this.resolutions?.listActiveOccurrenceIds(
        query.actorId,
        window,
      )) ?? new Set<string>();
    const projected = await Promise.all(
      this.sources.map((source) =>
        source.occurrencesFor(
          query.actorId,
          window,
          MAX_PROJECTED_OCCURRENCES,
          resolved,
        ),
      ),
    );
    const moved =
      (await this.rescheduled?.occurrencesFor(
        query.actorId,
        window,
        MAX_PROJECTED_OCCURRENCES,
      )) ?? [];
    const merged = projected.flat();
    if (merged.length + moved.length > MAX_PROJECTED_OCCURRENCES) {
      throw new ForecastWindowTooLargeError(MAX_PROJECTED_OCCURRENCES);
    }
    // The original date of a reschedule is resolved; its new date is not
    // filtered by the resolved keys, since it keeps the same identity.
    const occurrences = orderProjectedOccurrences([
      ...orderProjectedOccurrences(merged, resolved),
      ...moved,
    ]);
    return {
      horizon,
      occurrences,
      totals: forecastTotals(occurrences),
      window,
    };
  }
}

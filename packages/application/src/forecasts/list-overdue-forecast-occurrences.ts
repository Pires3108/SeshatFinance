import {
  CivilDate,
  civilDateAt,
  classifyDue,
  decodeOccurrenceId,
  eventResolutionKey,
  ForecastWindowTooLargeError,
  MAX_PROJECTED_OCCURRENCES,
  occurrenceDueInstant,
  orderProjectedOccurrences,
  projectEvent,
  projectOccurrences,
  type ForecastDueStatus,
  type ForecastWindow,
  type ProjectedOccurrence,
  type RecurrenceRule,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import {
  placeReschedules,
  type RescheduledOccurrenceReader,
} from './decide-forecast-occurrence.js';
import type { RecurrenceProjectionReader } from './list-forecast-occurrences.js';
import type { ForecastEventRepository } from './manage-forecast-event.js';
import type { ResolvedOccurrenceReader } from './realize-forecast-occurrence.js';

/**
 * - `pending`: overdue and unresolved (status `overdue`). Obligations since
 *   the start of the rule or the event (INV-024), and optional occurrences
 *   until 48 h after due. Recurrences and future events.
 * - `archived`: optional recurrence occurrences 48 h or more past due
 *   (status `expired`), classified at read time and never written (ADR-045).
 *   Archived future events are listed by GET /forecast-events.
 */
export const overdueOccurrenceLists = ['pending', 'archived'] as const;
export type OverdueOccurrenceList = (typeof overdueOccurrenceLists)[number];

export const DEFAULT_OVERDUE_PAGE_SIZE = 50;
export const MAX_OVERDUE_PAGE_SIZE = 100;
/** Civil days generated per step while filling one page. */
const SCAN_STEP_DAYS = 92;
const FIRST_DATE = CivilDate.of(1, 1, 1);

export class InvalidForecastCursorError extends Error {
  public constructor() {
    super('The cursor is not valid.');
    this.name = 'InvalidForecastCursorError';
  }
}

export type OverdueOccurrenceItem = Readonly<{
  occurrence: ProjectedOccurrence;
  status: ForecastDueStatus;
}>;

export type OverdueOccurrencePage = Readonly<{
  items: readonly OverdueOccurrenceItem[];
  /** Opaque; null on the last page. */
  nextCursor: string | null;
}>;

export type ListOverdueForecastOccurrencesQuery = Readonly<{
  actorId: string;
  list: OverdueOccurrenceList;
  cursor?: string | undefined;
  limit?: number | undefined;
}>;

type Cursor = Readonly<{ scheduledOn: CivilDate; id: string }>;

/**
 * The paginated lists outside the 12-month horizon (US-063, ADR-045:
 * "Pendências: a lista de pendências fica fora do horizonte. Ela tem
 * paginação própria"). Ordered by civil date, then id, with a keyset cursor.
 * Computed on read with an injected clock; nothing is written.
 */
export class ListOverdueForecastOccurrencesUseCase {
  public constructor(
    private readonly rules: RecurrenceProjectionReader,
    private readonly resolutions: ResolvedOccurrenceReader &
      RescheduledOccurrenceReader,
    private readonly events: Pick<ForecastEventRepository, 'listForOwner'>,
    private readonly clock: Clock,
  ) {}

  public async execute(
    query: ListOverdueForecastOccurrencesQuery,
  ): Promise<OverdueOccurrencePage> {
    const limit = query.limit ?? DEFAULT_OVERDUE_PAGE_SIZE;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_OVERDUE_PAGE_SIZE
    ) {
      throw new RangeError('The page size is out of range.');
    }
    const cursor =
      query.cursor === undefined ? null : decodeCursor(query.cursor);
    const now = this.clock.now();
    // Overdue means due before `now`; no zone is ahead of UTC by a day or
    // more, so every overdue date is before the UTC date + 2.
    const upper = civilDateAt(now, 'UTC').addDays(2);
    const from = cursor?.scheduledOn ?? FIRST_DATE;
    const scan: ForecastWindow = { from, toExclusive: upper };
    const [rules, resolved, refs, events] = await Promise.all([
      this.rules.listForProjection(query.actorId, scan),
      this.resolutions.listActiveOccurrenceIds(query.actorId, scan),
      this.resolutions.listActiveReschedules(
        query.actorId,
        scan,
        MAX_PROJECTED_OCCURRENCES,
      ),
      query.list === 'pending'
        ? this.events.listForOwner(query.actorId, 'active')
        : Promise.resolve([]),
    ]);
    if (refs.length > MAX_PROJECTED_OCCURRENCES) {
      throw new ForecastWindowTooLargeError(MAX_PROJECTED_OCCURRENCES);
    }
    const owned = rules.filter((rule) => rule.isOwnedBy(query.actorId));
    const byId = new Map<string, RecurrenceRule>(
      owned.map((rule) => [rule.id, rule]),
    );
    const moved = placeReschedules(refs, (id) => byId.get(id) ?? null);
    const dated = events
      .filter((event) => event.isOwnedBy(query.actorId))
      .map((event) => projectEvent(event, scan))
      .filter((item): item is ProjectedOccurrence => item !== null)
      .filter((item) => !resolved.has(eventResolutionKey(item.eventId ?? '')));
    const start = earliest(
      from,
      [
        ...owned.map((rule) => rule.startOn),
        ...moved.map((item) => item.scheduledOn),
        ...dated.map((item) => item.scheduledOn),
      ],
      upper,
    );

    const page: OverdueOccurrenceItem[] = [];
    let stepFrom = start;
    while (stepFrom.compare(upper) < 0 && page.length <= limit) {
      const stepTo = earlier(stepFrom.addDays(SCAN_STEP_DAYS), upper);
      const step: ForecastWindow = { from: stepFrom, toExclusive: stepTo };
      const inStep = (item: ProjectedOccurrence): boolean =>
        item.scheduledOn.compare(stepFrom) >= 0 &&
        item.scheduledOn.compare(stepTo) < 0;
      const candidates = orderProjectedOccurrences([
        ...projectOccurrences(
          { recurrences: owned },
          step,
          resolved,
          Number.MAX_SAFE_INTEGER,
        ),
        ...moved.filter(inStep),
        ...dated.filter(inStep),
      ]);
      for (const occurrence of candidates) {
        if (cursor !== null && !isAfter(occurrence, cursor)) continue;
        const status = classifyDue({
          dueInstant: occurrenceDueInstant(occurrence),
          mandatory: occurrence.mandatory,
          now,
        });
        if (!belongs(query.list, occurrence, status)) continue;
        page.push({ occurrence, status });
        if (page.length > limit) break;
      }
      stepFrom = stepTo;
    }
    const items = page.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        page.length > limit && last !== undefined
          ? encodeCursor(last.occurrence)
          : null,
    };
  }
}

function belongs(
  list: OverdueOccurrenceList,
  occurrence: ProjectedOccurrence,
  status: ForecastDueStatus,
): boolean {
  return list === 'pending'
    ? status === 'overdue'
    : status === 'expired' && occurrence.source === 'recurrence';
}

function isAfter(occurrence: ProjectedOccurrence, cursor: Cursor): boolean {
  const byDate = occurrence.scheduledOn.compare(cursor.scheduledOn);
  if (byDate !== 0) return byDate > 0;
  return occurrence.id > cursor.id;
}

function earliest(
  from: CivilDate,
  dates: readonly CivilDate[],
  upper: CivilDate,
): CivilDate {
  let first = upper;
  for (const date of dates) {
    if (date.compare(first) < 0) first = date;
  }
  return first.compare(from) < 0 ? from : first;
}

function earlier(left: CivilDate, right: CivilDate): CivilDate {
  return left.compare(right) <= 0 ? left : right;
}

/** `yyyy-mm-dd~{occurrenceId}`: URL-safe; clients treat it as opaque. */
export function encodeCursor(occurrence: ProjectedOccurrence): string {
  return `${occurrence.scheduledOn.toString()}~${occurrence.id}`;
}

function decodeCursor(value: string): Cursor {
  const separator = value.indexOf('~');
  if (separator !== 10 || value.length > 160) {
    throw new InvalidForecastCursorError();
  }
  const date = value.slice(0, separator);
  const id = value.slice(separator + 1);
  let scheduledOn: CivilDate;
  try {
    scheduledOn = CivilDate.parse(date);
    decodeOccurrenceId(id);
  } catch {
    throw new InvalidForecastCursorError();
  }
  if (scheduledOn.toString() !== date) throw new InvalidForecastCursorError();
  return { id, scheduledOn };
}

import {
  CivilDate,
  civilDateAt,
  classifyDue,
  decodeOccurrenceId,
  ForecastWindowTooLargeError,
  occurrenceDueInstant,
  OPTIONAL_EXPIRY_MS,
  orderProjectedOccurrences,
  projectEvent,
  projectOccurrences,
  type ForecastDueStatus,
  type ForecastEvent,
  type ForecastWindow,
  type ProjectedOccurrence,
  type RecurrenceRule,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import {
  placeReschedules,
  type RescheduledOccurrenceReader,
  type RescheduledOccurrenceRef,
} from './decide-forecast-occurrence.js';
import type { RecurrenceProjectionReader } from './list-forecast-occurrences.js';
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
/** Longest civil-day step generated at once. */
const MAX_STEP_DAYS = 92;
/**
 * Occurrences one step may generate: a rule yields at most one occurrence
 * per civil day, so a step spans this many rule-days at most.
 */
const STEP_RULE_DAYS = 10_000;
/** Steps and generated occurrences one request may spend. */
const MAX_STEPS = 40;
const REQUEST_BUDGET = 50_000;
/** Rows one step reads from each source before it shortens the step. */
const SOURCE_PAGE = 500;
const FIRST_DATE = CivilDate.of(1, 1, 1);

export class InvalidForecastCursorError extends Error {
  public constructor() {
    super('The cursor is not valid.');
    this.name = 'InvalidForecastCursorError';
  }
}

/**
 * Owner-scoped read of the future events the pending list may show: stored
 * active, dated, without an active realization, due inside the window,
 * mandatory or due on/after `optionalFrom`. Ordered by due date then id,
 * at most `limit + 1`.
 */
export interface OverdueEventReader {
  listOverdueCandidates(
    ownerId: string,
    window: ForecastWindow,
    optionalFrom: CivilDate,
    limit: number,
  ): Promise<readonly ForecastEvent[]>;
}

export type OverdueOccurrenceItem = Readonly<{
  occurrence: ProjectedOccurrence;
  status: ForecastDueStatus;
}>;

export type OverdueOccurrencePage = Readonly<{
  items: readonly OverdueOccurrenceItem[];
  /**
   * Opaque. Null on the last page. A page shorter than the limit with a
   * cursor means the scan stopped at its per-request budget: continue.
   */
  nextCursor: string | null;
}>;

export type ListOverdueForecastOccurrencesQuery = Readonly<{
  actorId: string;
  list: OverdueOccurrenceList;
  cursor?: string | undefined;
  limit?: number | undefined;
}>;

/** After `id` on `scheduledOn`; a null id continues from the whole date. */
type Cursor = Readonly<{ scheduledOn: CivilDate; id: string | null }>;

/**
 * The paginated lists outside the 12-month horizon (US-063, ADR-045:
 * "Pendências: a lista de pendências fica fora do horizonte. Ela tem
 * paginação própria"). Ordered by civil date, then id, with a keyset cursor.
 * Computed on read with an injected clock; nothing is written.
 *
 * Every request is bounded: steps are sized by the number of rules, each
 * step reads the resolutions, reschedules and events of its own window
 * only, and a request stops after MAX_STEPS steps or REQUEST_BUDGET
 * generated occurrences with a continuation cursor. Optional rules are
 * generated only where they can match: from 48 h before now on `pending`,
 * and never for obligations on `archived`.
 */
export class ListOverdueForecastOccurrencesUseCase {
  public constructor(
    private readonly rules: RecurrenceProjectionReader,
    private readonly resolutions: ResolvedOccurrenceReader &
      RescheduledOccurrenceReader,
    private readonly events: OverdueEventReader,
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
    const now = this.clock.now();
    // Overdue means due before `now`; no zone is ahead of UTC by a day or
    // more, so every overdue date is before the UTC date + 2.
    const upper = civilDateAt(now, 'UTC').addDays(2);
    const cursor =
      query.cursor === undefined ? null : decodeCursor(query.cursor, upper);
    const from = cursor?.scheduledOn ?? FIRST_DATE;
    // An optional occurrence is overdue only while now < due + 48 h, and its
    // due instant is at most a day after its civil date in any zone.
    const optionalFrom = civilDateAt(
      new Date(now.getTime() - OPTIONAL_EXPIRY_MS),
      'UTC',
    ).addDays(-2);
    const pending = query.list === 'pending';
    const scan: ForecastWindow = { from, toExclusive: upper };

    const owned = (
      await this.rules.listForProjection(query.actorId, scan)
    ).filter((rule) => rule.isOwnedBy(query.actorId));
    const mandatoryRules = pending
      ? owned.filter((rule) => hasVersion(rule, true))
      : [];
    const optionalRules = owned.filter((rule) => hasVersion(rule, false));
    const byId = new Map(owned.map((rule) => [rule.id, rule]));
    const optionalWindow = (window: ForecastWindow): ForecastWindow | null => {
      const start = pending ? later(window.from, optionalFrom) : window.from;
      return start.compare(window.toExclusive) < 0
        ? { from: start, toExclusive: window.toExclusive }
        : null;
    };

    // The first date any source can contribute, so empty years are skipped.
    const [firstRef] = await this.resolutions.listActiveReschedules(
      query.actorId,
      scan,
      0,
    );
    const [firstEvent] = pending
      ? await this.events.listOverdueCandidates(
          query.actorId,
          scan,
          optionalFrom,
          0,
        )
      : [];
    const starts = [
      ...mandatoryRules.map((rule) => rule.startOn),
      ...optionalRules.map((rule) =>
        pending ? later(rule.startOn, optionalFrom) : rule.startOn,
      ),
      ...(firstRef === undefined ? [] : [firstRef.rescheduledOn]),
      ...(firstEvent?.due == null ? [] : [firstEvent.due.on]),
    ];
    let stepFrom = later(from, earliest(starts, upper));
    const ruleCount = Math.max(1, mandatoryRules.length + optionalRules.length);
    const stepDays = Math.max(
      1,
      Math.min(MAX_STEP_DAYS, Math.floor(STEP_RULE_DAYS / ruleCount)),
    );

    const page: OverdueOccurrenceItem[] = [];
    let steps = 0;
    let generated = 0;
    while (
      stepFrom.compare(upper) < 0 &&
      page.length <= limit &&
      steps < MAX_STEPS &&
      generated < REQUEST_BUDGET
    ) {
      let stepTo = earlier(stepFrom.addDays(stepDays), upper);
      const window = (): ForecastWindow => ({
        from: stepFrom,
        toExclusive: stepTo,
      });
      const [resolved, refs, events] = await Promise.all([
        this.resolutions.listActiveOccurrenceIds(query.actorId, window()),
        this.resolutions.listActiveReschedules(
          query.actorId,
          window(),
          SOURCE_PAGE,
        ),
        pending
          ? this.events.listOverdueCandidates(
              query.actorId,
              window(),
              optionalFrom,
              SOURCE_PAGE,
            )
          : Promise.resolve([]),
      ]);
      // More rows than one read: end the step before the last date read, so
      // every date kept is complete. One date with more rows is refused.
      stepTo = shortened(
        stepFrom,
        stepTo,
        refs.map((ref) => ref.rescheduledOn),
      );
      stepTo = shortened(
        stepFrom,
        stepTo,
        events.map((event) => event.due?.on ?? stepFrom),
      );
      const step = window();
      const inStep = (date: CivilDate): boolean =>
        date.compare(step.from) >= 0 && date.compare(step.toExclusive) < 0;
      const optionalStep = optionalWindow(step);
      const generatedHere = [
        ...projectOccurrences(
          { recurrences: mandatoryRules },
          step,
          resolved,
          Number.MAX_SAFE_INTEGER,
        ),
        ...(optionalStep === null
          ? []
          : projectOccurrences(
              { recurrences: optionalRules },
              optionalStep,
              resolved,
              Number.MAX_SAFE_INTEGER,
            )),
      ];
      generated += generatedHere.length;
      const candidates = orderProjectedOccurrences([
        ...generatedHere,
        ...placeReschedules(
          refs.filter((ref: RescheduledOccurrenceRef) =>
            inStep(ref.rescheduledOn),
          ),
          (id) => byId.get(id) ?? null,
        ),
        ...events
          .filter((event) => event.isOwnedBy(query.actorId))
          .map((event) => projectEvent(event, step))
          .filter((item): item is ProjectedOccurrence => item !== null),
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
      steps += 1;
    }
    const items = page.slice(0, limit);
    const last = items.at(-1);
    if (page.length > limit && last !== undefined) {
      return { items, nextCursor: encodeCursor(last.occurrence) };
    }
    return {
      items,
      // Budget spent before the end: continue from the first unscanned date.
      nextCursor:
        stepFrom.compare(upper) < 0 ? `${stepFrom.toString()}~` : null,
    };
  }
}

function hasVersion(rule: RecurrenceRule, mandatory: boolean): boolean {
  return rule.versions.some((version) => version.mandatory === mandatory);
}

/**
 * A source read returned more than SOURCE_PAGE rows: end the step at the
 * date of the first unread row (exclusive), so no date is cut in half.
 */
function shortened(
  stepFrom: CivilDate,
  stepTo: CivilDate,
  dates: readonly CivilDate[],
): CivilDate {
  const cut = dates[SOURCE_PAGE];
  if (dates.length <= SOURCE_PAGE || cut === undefined) return stepTo;
  if (cut.compare(stepFrom) <= 0) {
    throw new ForecastWindowTooLargeError(SOURCE_PAGE);
  }
  return earlier(cut, stepTo);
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
  return cursor.id === null || occurrence.id > cursor.id;
}

function earliest(dates: readonly CivilDate[], upper: CivilDate): CivilDate {
  let first = upper;
  for (const date of dates) {
    if (date.compare(first) < 0) first = date;
  }
  return first;
}

function earlier(left: CivilDate, right: CivilDate): CivilDate {
  return left.compare(right) <= 0 ? left : right;
}

function later(left: CivilDate, right: CivilDate): CivilDate {
  return left.compare(right) >= 0 ? left : right;
}

/**
 * `yyyy-mm-dd~{occurrenceId}` after an item, or `yyyy-mm-dd~` to continue
 * from a whole date. URL-safe; clients treat it as opaque.
 */
export function encodeCursor(occurrence: ProjectedOccurrence): string {
  return `${occurrence.scheduledOn.toString()}~${occurrence.id}`;
}

function decodeCursor(value: string, upper: CivilDate): Cursor {
  const separator = value.indexOf('~');
  if (separator !== 10 || value.length > 160) {
    throw new InvalidForecastCursorError();
  }
  const date = value.slice(0, separator);
  const id = value.slice(separator + 1);
  let scheduledOn: CivilDate;
  try {
    scheduledOn = CivilDate.parse(date);
    if (id !== '') decodeOccurrenceId(id);
  } catch {
    throw new InvalidForecastCursorError();
  }
  // Never issued: not canonical, or after every overdue date.
  if (scheduledOn.toString() !== date || scheduledOn.compare(upper) >= 0) {
    throw new InvalidForecastCursorError();
  }
  return { id: id === '' ? null : id, scheduledOn };
}

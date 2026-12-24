import {
  CivilDate,
  civilDateAt,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  ForecastWindowTooLargeError,
  goalDeadlineCondition,
  invoiceNotificationTriggers,
  negativeBalanceCondition,
  NOTIFICATION_LEAD_DAYS,
  obligationNotificationTrigger,
  occurrenceDueInstant,
  originalScheduledOn,
  projectEvent,
  projectOccurrences,
  rescheduledProjected,
  resolveCurrentOccurrence,
  resolveEventOccurrence,
  type ForecastWindow,
  type Money,
  type NotificationConditionState,
  type NotificationMarkKey,
  type NotificationTrigger,
  type NotificationType,
  type ProjectedOccurrence,
  type RecurrenceRule,
} from '@seshat/domain';

import type { AccountRepository } from '../accounts/create-account.js';
import type { CreditCardRepository } from '../cards/create-credit-card.js';
import {
  InvoiceDueStateResolver,
  type CardInvoiceDateReader,
  type CardInvoiceRepository,
} from '../cards/manage-card-invoice.js';
import {
  placeReschedules,
  type ForecastOccurrenceDecisionRepository,
} from '../forecasts/decide-forecast-occurrence.js';
import type { RecurrenceProjectionReader } from '../forecasts/list-forecast-occurrences.js';
import type { OverdueEventReader } from '../forecasts/list-overdue-forecast-occurrences.js';
import type { ForecastEventRepository } from '../forecasts/manage-forecast-event.js';
import type { RecurrenceRuleRepository } from '../forecasts/manage-recurrence-rule.js';
import type { ResolvedOccurrenceReader } from '../forecasts/realize-forecast-occurrence.js';
import type {
  GoalCalendar,
  GoalDeadlineReader,
  GoalProgressReader,
  GoalRepository,
} from '../goals/manage-goal.js';
import type { Clock } from '../ports/clock.js';

/** What a mark records, without its owner. */
export type NotificationCondition = Readonly<
  Pick<NotificationMarkKey, 'trigger' | 'source' | 'referenceDate'>
>;

/**
 * A condition that holds now. `silent`: it is recorded without a notice,
 * because a later one of the same record speaks for it (ADR-068).
 */
export type DetectedNotificationCondition = NotificationCondition &
  Readonly<{ silent?: true }>;

export type DetectedNotificationConditions = Readonly<{
  /** Conditions that hold now. */
  conditions: readonly DetectedNotificationCondition[];
  /** Records that could not be read; their conditions are unknown. */
  failed: number;
}>;

/**
 * The conditions of one notification type, read through the ports of the
 * module that owns the records. It never writes.
 */
export interface NotificationConditionSource {
  readonly type: NotificationType;
  /** What holds now, in a limited window. */
  detect(ownerId: string): Promise<DetectedNotificationConditions>;
  /**
   * The state of one recorded condition, read from its own record: missing
   * from `detect` is never a reason to say that it ended.
   */
  check(
    ownerId: string,
    condition: NotificationCondition,
  ): Promise<NotificationConditionState>;
}

/** Negative balance of active accounts (US-087). */
export class NegativeBalanceConditionSource implements NotificationConditionSource {
  public readonly type = 'negative_balance';

  public constructor(
    private readonly accounts: Pick<
      AccountRepository,
      'findByIdForOwner' | 'listForOwner'
    >,
    private readonly balances: Readonly<{
      execute(accountId: string, actorId: string): Promise<Money>;
    }>,
    private readonly calendar: Pick<GoalCalendar, 'today'>,
  ) {}

  public async detect(
    ownerId: string,
  ): Promise<DetectedNotificationConditions> {
    const today = await this.calendar.today(ownerId);
    return collect(
      await this.accounts.listForOwner(ownerId, 'active'),
      async (account) => {
        const balance = await this.balances.execute(account.id, ownerId);
        return negativeBalanceCondition({
          balance,
          lifecycle: account.lifecycle,
        }) === 'holds'
          ? [
              {
                referenceDate: today,
                source: { accountId: account.id, kind: 'account' },
                trigger: 'balance_negative',
              },
            ]
          : [];
      },
    );
  }

  public async check(
    ownerId: string,
    { source }: NotificationCondition,
  ): Promise<NotificationConditionState> {
    if (source.kind !== 'account') return 'unknown';
    const account = await this.accounts.findByIdForOwner(
      source.accountId,
      ownerId,
    );
    if (account === null) return 'ended';
    return negativeBalanceCondition({
      balance: await this.balances.execute(account.id, ownerId),
      lifecycle: account.lifecycle,
    });
  }
}

/** Closing and due dates of card invoices (US-087, ADR-041). */
export class CardInvoiceConditionSource implements NotificationConditionSource {
  public readonly type = 'card_invoice';

  public constructor(
    private readonly cards: Pick<CreditCardRepository, 'findByIdForOwner'>,
    private readonly invoices: Pick<CardInvoiceRepository, 'findForCard'> &
      CardInvoiceDateReader,
    private readonly states: Pick<InvoiceDueStateResolver, 'today'>,
  ) {}

  public async detect(
    ownerId: string,
  ): Promise<DetectedNotificationConditions> {
    const today = await this.states.today(ownerId);
    return collect(
      await this.invoices.listClosingOrDueBetween(
        ownerId,
        today,
        today.addDays(NOTIFICATION_LEAD_DAYS),
      ),
      ({ cardId, closesOn }) =>
        this.conditionsOf(ownerId, cardId, closesOn, today),
    );
  }

  public async check(
    ownerId: string,
    condition: NotificationCondition,
  ): Promise<NotificationConditionState> {
    const { source } = condition;
    if (source.kind !== 'card_invoice') return 'unknown';
    const current = await this.conditionsOf(
      ownerId,
      source.cardId,
      source.closesOn.toString(),
      await this.states.today(ownerId),
    );
    return stateAmong(current, condition);
  }

  /** None when the card or the invoice does not exist: neither has a trash. */
  private async conditionsOf(
    ownerId: string,
    cardId: string,
    closesOn: string,
    today: CivilDate,
  ): Promise<readonly NotificationCondition[]> {
    const card = await this.cards.findByIdForOwner(cardId, ownerId);
    if (card === null) return [];
    const view = await this.invoices.findForCard(cardId, closesOn, ownerId);
    if (view === null) return [];
    const { invoice } = view;
    return invoiceNotificationTriggers({
      closesOn: invoice.closesOn,
      due: InvoiceDueStateResolver.apply(view, card, today).due,
      status: invoice.status,
      today,
    }).map((trigger) => ({
      referenceDate:
        trigger === 'invoice_closing_soon'
          ? invoice.closesOn
          : CivilDate.parse(invoice.toSnapshot().dueOn),
      source: { cardId, closesOn: invoice.closesOn, kind: 'card_invoice' },
      trigger,
    }));
  }
}

/** Obligations due longer ago than this are not detected (ADR-068). */
export const OVERDUE_DETECTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A rule has at most one occurrence per day, so this bounds one step. */
const STEP_RULE_DAYS = 10_000;
/** Reschedules or events of one step; more is refused, never truncated. */
const STEP_SOURCE_LIMIT = 5_000;

type Registered = Readonly<{
  occurrence: ProjectedOccurrence;
  /** When the rule or the event was registered. */
  registeredAt: Date;
}>;

/** Mandatory occurrences of recurrences and future events (US-087). */
export class ObligationConditionSource implements NotificationConditionSource {
  public readonly type = 'obligation';

  public constructor(
    private readonly rules: Pick<RecurrenceRuleRepository, 'findByIdForOwner'> &
      RecurrenceProjectionReader,
    private readonly resolutions: Pick<
      ForecastOccurrenceDecisionRepository,
      'findActiveForOccurrence' | 'listActiveReschedules'
    > &
      ResolvedOccurrenceReader,
    private readonly events: Pick<ForecastEventRepository, 'findByIdForOwner'> &
      OverdueEventReader,
    private readonly clock: Clock,
  ) {}

  public async detect(
    ownerId: string,
  ): Promise<DetectedNotificationConditions> {
    const now = this.clock.now();
    const today = civilDateAt(now, 'UTC');
    // The date in any zone is at most one day away from the UTC date, and an
    // obligation falls due up to one day after its own date.
    const from = today.addDays(-(OVERDUE_DETECTION_DAYS + 2));
    const toExclusive = today.addDays(NOTIFICATION_LEAD_DAYS + 2);
    const rules = (
      await this.rules.listForProjection(ownerId, { from, toExclusive })
    ).filter(
      (rule) =>
        rule.isOwnedBy(ownerId) &&
        rule.versions.some((version) => version.mandatory),
    );
    const stepDays = Math.max(
      1,
      Math.floor(STEP_RULE_DAYS / Math.max(1, rules.length)),
    );
    const found = new Map<string, PlacedCondition>();
    for (
      let start = from;
      start.compare(toExclusive) < 0;
      start = start.addDays(stepDays)
    ) {
      const end = start.addDays(stepDays);
      const window: ForecastWindow = {
        from: start,
        toExclusive: end.compare(toExclusive) < 0 ? end : toExclusive,
      };
      for (const item of await this.pending(ownerId, rules, window)) {
        const dueAt = occurrenceDueInstant(item.occurrence).getTime();
        const condition = conditionOf(item, now);
        if (
          condition !== null &&
          now.getTime() - dueAt <= OVERDUE_DETECTION_DAYS * DAY_MS
        )
          found.set(item.occurrence.id, { condition, dueAt });
      }
    }
    return {
      conditions: silenceEarlierOverdue([...found.values()]),
      failed: 0,
    };
  }

  public async check(
    ownerId: string,
    condition: NotificationCondition,
  ): Promise<NotificationConditionState> {
    const { source } = condition;
    let current: Registered | null;
    if (source.kind === 'recurrence_occurrence') {
      const rule = await this.rules.findByIdForOwner(source.ruleId, ownerId);
      if (rule?.lifecycle === 'trashed') return 'unknown';
      current =
        rule === null
          ? null
          : await this.pendingOfRule(ownerId, rule, source.scheduledOn);
    } else if (source.kind === 'forecast_event') {
      const event = await this.events.findByIdForOwner(source.eventId, ownerId);
      if (event?.lifecycle === 'trashed') return 'unknown';
      const occurrence =
        event === null
          ? null
          : resolveEventOccurrence(event, {
              eventId: event.id,
              source: 'event',
            });
      const resolved =
        occurrence !== null &&
        (await this.resolutions.findActiveForOccurrence(
          encodeEventOccurrenceId(source.eventId),
          ownerId,
        )) !== null;
      current =
        event === null || occurrence === null || resolved
          ? null
          : { occurrence, registeredAt: event.toSnapshot().createdAt };
    } else return 'unknown';
    const now =
      current === null ? null : conditionOf(current, this.clock.now());
    return stateAmong(now === null ? [] : [now], condition);
  }

  /** Every unresolved occurrence of the window, on its current date. */
  private async pending(
    ownerId: string,
    rules: readonly RecurrenceRule[],
    window: ForecastWindow,
  ): Promise<readonly Registered[]> {
    const resolved = await this.resolutions.listActiveOccurrenceIds(
      ownerId,
      window,
    );
    const refs = await this.resolutions.listActiveReschedules(
      ownerId,
      window,
      STEP_SOURCE_LIMIT,
    );
    // An optional event never notifies, so none is asked for.
    const events = await this.events.listOverdueCandidates(
      ownerId,
      window,
      window.toExclusive,
      STEP_SOURCE_LIMIT,
    );
    if (Math.max(refs.length, events.length) > STEP_SOURCE_LIMIT)
      throw new ForecastWindowTooLargeError(STEP_SOURCE_LIMIT);

    // A rule that ended before the window may have a date moved into it.
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    for (const { ruleId } of refs) {
      if (byId.has(ruleId)) continue;
      const rule = await this.rules.findByIdForOwner(ruleId, ownerId);
      if (rule !== null) byId.set(ruleId, rule);
    }
    const registered = new Map(
      [...byId].map(([id, rule]) => [id, rule.toSnapshot().createdAt]),
    );
    return [
      ...[
        ...projectOccurrences(
          { recurrences: rules },
          window,
          resolved,
          Number.MAX_SAFE_INTEGER,
        ),
        ...placeReschedules(refs, (id) => byId.get(id) ?? null),
      ].flatMap((occurrence) => {
        const registeredAt = registered.get(occurrence.ruleId ?? '');
        return registeredAt === undefined ? [] : [{ occurrence, registeredAt }];
      }),
      ...events.flatMap((event) => {
        const occurrence = event.isOwnedBy(ownerId)
          ? projectEvent(event, window)
          : null;
        return occurrence === null
          ? []
          : [{ occurrence, registeredAt: event.toSnapshot().createdAt }];
      }),
    ];
  }

  /** Null when the date no longer occurs, was confirmed or was discarded. */
  private async pendingOfRule(
    ownerId: string,
    rule: RecurrenceRule,
    scheduledOn: CivilDate,
  ): Promise<Registered | null> {
    const occurrence = resolveCurrentOccurrence(rule, rule.id, scheduledOn);
    if (occurrence === null) return null;
    // Resolutions are found by rule and date, whatever the version.
    const resolution = await this.resolutions.findActiveForOccurrence(
      encodeRecurrenceOccurrenceId(rule.id, 1, scheduledOn),
      ownerId,
    );
    const registeredAt = rule.toSnapshot().createdAt;
    if (resolution === null) return { occurrence, registeredAt };
    const movedTo =
      resolution.resolutionState === 'rescheduled'
        ? resolution.rescheduledOn
        : null;
    return movedTo === null
      ? null
      : { occurrence: rescheduledProjected(occurrence, movedTo), registeredAt };
  }
}

/** Deadlines of goals in progress (US-087, ADR-043). */
export class GoalDeadlineConditionSource implements NotificationConditionSource {
  public readonly type = 'goal';

  public constructor(
    private readonly goals: Pick<GoalRepository, 'findByIdForOwner'> &
      GoalDeadlineReader,
    private readonly progress: Pick<GoalProgressReader, 'view'>,
    private readonly calendar: Pick<GoalCalendar, 'today'>,
  ) {}

  public async detect(
    ownerId: string,
  ): Promise<DetectedNotificationConditions> {
    const today = await this.calendar.today(ownerId);
    return collect(
      await this.goals.listActiveIdsWithDeadlineBetween(
        ownerId,
        today,
        today.addDays(NOTIFICATION_LEAD_DAYS),
      ),
      async (goalId) => {
        const goal = await this.goals.findByIdForOwner(goalId, ownerId);
        if (goal === null) return [];
        const { deadline } = goal;
        const { status } = (await this.progress.view(ownerId, goal)).progress;
        return deadline !== null &&
          goalDeadlineCondition({ deadline, status, today }) === 'holds'
          ? [
              {
                referenceDate: deadline,
                source: { goalId: goal.id, kind: 'goal' },
                trigger: 'goal_deadline_soon',
              },
            ]
          : [];
      },
    );
  }

  public async check(
    ownerId: string,
    { referenceDate, source }: NotificationCondition,
  ): Promise<NotificationConditionState> {
    if (source.kind !== 'goal') return 'unknown';
    const goal = await this.goals.findByIdForOwner(source.goalId, ownerId);
    if (goal?.deadline?.equals(referenceDate) !== true) return 'ended';
    return goalDeadlineCondition({
      deadline: goal.deadline,
      status: (await this.progress.view(ownerId, goal)).progress.status,
      today: await this.calendar.today(ownerId),
    });
  }
}

type PlacedCondition = Readonly<{
  condition: NotificationCondition;
  /** When the occurrence falls due, in epoch milliseconds. */
  dueAt: number;
}>;

/**
 * Of the overdue dates of one recurrence, only the latest notifies: the
 * others are recorded in silence (ADR-068). It looks at what holds, never at
 * the marks, so splitting the work over several runs changes nothing. This is
 * the only place that decides it.
 */
function silenceEarlierOverdue(
  found: readonly PlacedCondition[],
): readonly DetectedNotificationCondition[] {
  const latest = new Map<string, number>();
  for (const { condition, dueAt } of found) {
    const series = overdueSeriesOf(condition);
    if (series !== null)
      latest.set(series, Math.max(dueAt, latest.get(series) ?? dueAt));
  }
  return found.map(({ condition, dueAt }): DetectedNotificationCondition => {
    const series = overdueSeriesOf(condition);
    return series !== null && dueAt < (latest.get(series) ?? dueAt)
      ? { ...condition, silent: true }
      : condition;
  });
}

/** The rule of an overdue occurrence; null for any other condition. */
export function overdueSeriesOf({
  source,
  trigger,
}: NotificationCondition): string | null {
  return trigger === 'obligation_overdue' &&
    source.kind === 'recurrence_occurrence'
    ? source.ruleId
    : null;
}

function conditionOf(
  { occurrence, registeredAt }: Registered,
  now: Date,
): NotificationCondition | null {
  const trigger = obligationNotificationTrigger({
    now,
    occurrence,
    registeredAt,
  });
  if (trigger === null) return null;
  // The original date names the occurrence; the notice shows the current one.
  return {
    referenceDate: occurrence.scheduledOn,
    source:
      occurrence.source === 'event'
        ? { eventId: occurrence.eventId ?? '', kind: 'forecast_event' }
        : {
            kind: 'recurrence_occurrence',
            ruleId: occurrence.ruleId ?? '',
            scheduledOn: originalScheduledOn(occurrence),
          },
    trigger,
  };
}

function stateAmong(
  current: readonly NotificationCondition[],
  recorded: Readonly<{
    trigger: NotificationTrigger;
    referenceDate: CivilDate;
  }>,
): NotificationConditionState {
  return current.some(
    ({ referenceDate, trigger }) =>
      trigger === recorded.trigger &&
      referenceDate.equals(recorded.referenceDate),
  )
    ? 'holds'
    : 'ended';
}

/** One record that cannot be read does not hide the others. */
async function collect<Item>(
  items: readonly Item[],
  read: (item: Item) => Promise<readonly NotificationCondition[]>,
): Promise<DetectedNotificationConditions> {
  const conditions: NotificationCondition[] = [];
  let failed = 0;
  for (const item of items) {
    try {
      conditions.push(...(await read(item)));
    } catch {
      failed += 1;
    }
  }
  return { conditions, failed };
}

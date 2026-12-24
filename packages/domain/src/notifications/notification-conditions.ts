import type { AccountLifecycle } from '../accounts/account.js';
import type { CivilDate } from '../calendar/civil-date.js';
import { civilDateAt } from '../calendar/zoned-time.js';
import type { CardInvoiceStatus } from '../cards/card-invoice.js';
import type { InvoiceDueStateView } from '../cards/invoice-due-state.js';
import { classifyDue } from '../forecasts/overdue.js';
import {
  occurrenceDueInstant,
  type ProjectedOccurrence,
} from '../forecasts/projection.js';
import type { GoalStatus } from '../goals/goal-progress.js';
import type { Money } from '../money/money.js';
import type { NotificationTrigger } from './notification.js';

/** "Soon" is this many civil days before the date, or fewer (ADR-054). */
export const NOTIFICATION_LEAD_DAYS = 3;
const DAY_MS = 86_400_000;

/**
 * - `holds`: the condition is true now;
 * - `ended`: it is no longer true, or its record was eliminated;
 * - `unknown`: nothing can be said, so nothing is recorded nor cleared.
 */
export const notificationConditionStates = [
  'holds',
  'ended',
  'unknown',
] as const;
export type NotificationConditionState =
  (typeof notificationConditionStates)[number];

/** From the third day before the date to the date itself, inclusive. */
export function isWithinNotificationLead(
  on: CivilDate,
  today: CivilDate,
): boolean {
  return isLeadDays(Math.round(on.compare(today) / DAY_MS));
}

function isLeadDays(days: number): boolean {
  return days >= 0 && days <= NOTIFICATION_LEAD_DAYS;
}

/**
 * An archived account starts no episode, and does not end one either: only a
 * balance back at zero or more does (ADR-054).
 */
export function negativeBalanceCondition(
  account: Readonly<{ lifecycle: AccountLifecycle; balance: Money }>,
): NotificationConditionState {
  if (account.lifecycle === 'trashed') return 'unknown';
  if (account.balance.toMinorUnits() >= 0n) return 'ended';
  return account.lifecycle === 'active' ? 'holds' : 'unknown';
}

/** `today` is the civil date in the zone of the holder's profile (ADR-041). */
export function invoiceNotificationTriggers(
  invoice: Readonly<{
    status: CardInvoiceStatus;
    closesOn: CivilDate;
    due: InvoiceDueStateView;
    today: CivilDate;
  }>,
): readonly NotificationTrigger[] {
  const { daysUntilDue, state } = invoice.due;
  const owed = state !== 'paid' && state !== 'no-purchases';
  return [
    ...(invoice.status === 'open' &&
    isWithinNotificationLead(invoice.closesOn, invoice.today)
      ? (['invoice_closing_soon'] as const)
      : []),
    ...(owed && isLeadDays(daysUntilDue)
      ? (['invoice_due_soon'] as const)
      : []),
  ];
}

/**
 * The trigger of an unresolved occurrence on its current date, in its own
 * zone. One already due when its rule or event was registered has none
 * (ADR-054).
 */
export function obligationNotificationTrigger(
  input: Readonly<{
    occurrence: ProjectedOccurrence;
    registeredAt: Date;
    now: Date;
  }>,
): 'obligation_due_soon' | 'obligation_overdue' | null {
  const { now, occurrence, registeredAt } = input;
  if (!occurrence.mandatory) return null;
  const dueInstant = occurrenceDueInstant(occurrence);
  const status = classifyDue({ dueInstant, mandatory: true, now });
  if (status === 'overdue')
    return dueInstant.getTime() >= registeredAt.getTime()
      ? 'obligation_overdue'
      : null;
  return isWithinNotificationLead(
    occurrence.scheduledOn,
    civilDateAt(now, occurrence.timeZone),
  )
    ? 'obligation_due_soon'
    : null;
}

/** Without a valid quote the situation of the goal is unknown (RN-070). */
export function goalDeadlineCondition(
  goal: Readonly<{
    deadline: CivilDate | null;
    status: GoalStatus;
    today: CivilDate;
  }>,
): NotificationConditionState {
  if (
    goal.deadline === null ||
    !isWithinNotificationLead(goal.deadline, goal.today)
  )
    return 'ended';
  if (goal.status === 'indeterminate') return 'unknown';
  return goal.status === 'in-progress' ? 'holds' : 'ended';
}

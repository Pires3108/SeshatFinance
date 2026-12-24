import { CivilDate } from '../calendar/civil-date.js';

/** The organizational types a user may switch off (RN-054, ADR-054). */
export const notificationTypes = [
  'negative_balance',
  'card_invoice',
  'obligation',
  'goal',
] as const;
export type NotificationType = (typeof notificationTypes)[number];

/**
 * Every type a notice may have. `security` has no preference, no launch and
 * no hourly check: its notices are always on (RN-054, ADR-054).
 */
export const noticeTypes = [...notificationTypes, 'security'] as const;
export type NoticeType = (typeof noticeTypes)[number];

export const notificationTriggers = [
  'balance_negative',
  'invoice_closing_soon',
  'invoice_due_soon',
  'obligation_due_soon',
  'obligation_overdue',
  'goal_deadline_soon',
  'password_changed',
  'all_sessions_revoked',
] as const;
export type NotificationTrigger = (typeof notificationTriggers)[number];
export type SecurityNotificationTrigger = Extract<
  NotificationTrigger,
  'password_changed' | 'all_sessions_revoked'
>;

/**
 * The record a notification leads to: identifiers only, never a copy of it.
 * A recurrence occurrence is named by rule and original date, not by its
 * occurrence id, because a revised rule gives the same date a new id and
 * would notify it again.
 */
export type NotificationSource =
  | Readonly<{ kind: 'account'; accountId: string }>
  | Readonly<{ kind: 'card_invoice'; cardId: string; closesOn: CivilDate }>
  | Readonly<{
      kind: 'recurrence_occurrence';
      ruleId: string;
      scheduledOn: CivilDate;
    }>
  | Readonly<{ kind: 'forecast_event'; eventId: string }>
  | Readonly<{ kind: 'goal'; goalId: string }>
  | Readonly<{ kind: 'security_event'; securityEventId: string }>;
export type NotificationSourceKind = NotificationSource['kind'];

/** The stored form of a source. */
export type NotificationSourceReference = Readonly<{
  sourceType: NotificationSourceKind;
  /** `{uuid}`, or `{uuid}.{yyyy-mm-dd}` when a date is part of the identity. */
  sourceId: string;
}>;

type TriggerRule = Readonly<{
  type: NoticeType;
  sources: readonly NotificationSourceKind[];
}>;

const triggerRules: Readonly<Record<NotificationTrigger, TriggerRule>> = {
  all_sessions_revoked: { sources: ['security_event'], type: 'security' },
  balance_negative: { sources: ['account'], type: 'negative_balance' },
  goal_deadline_soon: { sources: ['goal'], type: 'goal' },
  invoice_closing_soon: { sources: ['card_invoice'], type: 'card_invoice' },
  invoice_due_soon: { sources: ['card_invoice'], type: 'card_invoice' },
  obligation_due_soon: {
    sources: ['recurrence_occurrence', 'forecast_event'],
    type: 'obligation',
  },
  obligation_overdue: {
    sources: ['recurrence_occurrence', 'forecast_event'],
    type: 'obligation',
  },
  password_changed: { sources: ['security_event'], type: 'security' },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class InvalidNotificationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidNotificationError';
  }
}

export function notificationTypeOf(trigger: NotificationTrigger): NoticeType {
  return triggerRules[trigger].type;
}

/**
 * An episode lasts while the condition holds, whatever the date it is
 * checked on: only one mark of the source may be open at a time.
 */
export function isEpisodicTrigger(trigger: NotificationTrigger): boolean {
  return trigger === 'balance_negative';
}

export function encodeNotificationSource(
  source: NotificationSource,
): NotificationSourceReference {
  switch (source.kind) {
    case 'account':
      return reference(source.kind, source.accountId);
    case 'goal':
      return reference(source.kind, source.goalId);
    case 'forecast_event':
      return reference(source.kind, source.eventId);
    case 'security_event':
      return reference(source.kind, source.securityEventId);
    case 'card_invoice':
      return reference(source.kind, source.cardId, source.closesOn);
    case 'recurrence_occurrence':
      return reference(source.kind, source.ruleId, source.scheduledOn);
  }
}

export function decodeNotificationSource(
  value: Readonly<{ sourceType: string; sourceId: string }>,
): NotificationSource {
  const source = parseSource(value.sourceType, value.sourceId);
  // Only the canonical form is accepted.
  if (encodeNotificationSource(source).sourceId !== value.sourceId)
    throw new InvalidNotificationError('Unknown notification source.');
  return source;
}

function parseSource(sourceType: string, sourceId: string): NotificationSource {
  const [id = '', date] = sourceId.split('.', 2);
  switch (sourceType) {
    case 'account':
      return { accountId: id, kind: 'account' };
    case 'goal':
      return { goalId: id, kind: 'goal' };
    case 'forecast_event':
      return { eventId: id, kind: 'forecast_event' };
    case 'security_event':
      return { kind: 'security_event', securityEventId: id };
    case 'card_invoice':
      return {
        cardId: id,
        closesOn: CivilDate.parse(date ?? ''),
        kind: 'card_invoice',
      };
    case 'recurrence_occurrence':
      return {
        kind: 'recurrence_occurrence',
        ruleId: id,
        scheduledOn: CivilDate.parse(date ?? ''),
      };
    default:
      throw new InvalidNotificationError('Unknown notification source.');
  }
}

function reference(
  sourceType: NotificationSourceKind,
  id: string,
  date?: CivilDate,
): NotificationSourceReference {
  assertUuid(id);
  return {
    sourceId: date === undefined ? id : `${id}.${date.toString()}`,
    sourceType,
  };
}

/** What identifies one event for one user, whatever happens to its notice. */
export type NotificationMarkKey = Readonly<{
  ownerId: string;
  trigger: NotificationTrigger;
  source: NotificationSource;
  /**
   * Civil date the notice shows, in the zone of the source record, or of the
   * profile for a security event.
   */
  referenceDate: CivilDate;
}>;

/**
 * - `pending`: recorded with the type on, notification not created yet;
 * - `delivered`: notification created, whether or not it still exists;
 * - `suppressed`: recorded with the type off; never becomes a notification.
 */
export const notificationMarkStates = [
  'pending',
  'delivered',
  'suppressed',
] as const;
export type NotificationMarkState = (typeof notificationMarkStates)[number];

/** Deduplication record without text; it outlives the notification. */
export type NotificationMark = NotificationMarkKey &
  Readonly<{
    id: string;
    type: NoticeType;
    state: NotificationMarkState;
    createdAt: Date;
  }>;

/**
 * The preference at trigger time decides, not the one at delivery time.
 * Nothing suppresses a security notice (RN-054).
 */
export function createNotificationMark(
  input: NotificationMarkKey & Readonly<{ id: string; createdAt: Date }>,
  preferences: NotificationPreferences,
): NotificationMark {
  const { sources, type } = triggerRules[input.trigger];
  if (!sources.includes(input.source.kind))
    throw new InvalidNotificationError(
      'The source does not match the notification trigger.',
    );
  assertUuid(input.id);
  assertUuid(input.ownerId);
  return {
    ...input,
    state:
      type === 'security' || preferences.enabled[type]
        ? 'pending'
        : 'suppressed',
    type,
  };
}

export type Notification = Readonly<{
  id: string;
  ownerId: string;
  type: NoticeType;
  trigger: NotificationTrigger;
  source: NotificationSource;
  referenceDate: CivilDate;
  createdAt: Date;
  readAt: Date | null;
}>;

export type EnabledNotificationTypes = Readonly<
  Record<NotificationType, boolean>
>;

/** Security notices have no field here: they cannot be switched off. */
export type NotificationPreferences = Readonly<{
  enabled: EnabledNotificationTypes;
  version: number;
}>;

/** What applies to a user who never changed anything; no row is needed. */
export const defaultNotificationPreferences: NotificationPreferences = {
  enabled: {
    card_invoice: true,
    goal: true,
    negative_balance: true,
    obligation: true,
  },
  version: 1,
};

/**
 * Every type off, whatever the user chose: for what already held when the
 * triggers were launched, which gives no notice (ADR-054).
 */
export const silentNotificationPreferences: NotificationPreferences = {
  enabled: {
    card_invoice: false,
    goal: false,
    negative_balance: false,
    obligation: false,
  },
  version: 1,
};

/** The types whose value differs between two sets of preferences. */
export function changedNotificationTypes(
  current: EnabledNotificationTypes,
  next: EnabledNotificationTypes,
): readonly NotificationType[] {
  return notificationTypes.filter((type) => current[type] !== next[type]);
}

function assertUuid(value: string): void {
  if (!UUID.test(value))
    throw new InvalidNotificationError('A lowercase UUID is required.');
}

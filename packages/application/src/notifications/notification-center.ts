import {
  encodeRecurrenceOccurrenceId,
  encodeEventOccurrenceId,
  resolveCurrentOccurrence,
  type Notification,
  type NotificationSource,
} from '@seshat/domain';

import type { AccountRepository } from '../accounts/create-account.js';
import type { CreditCardRepository } from '../cards/create-credit-card.js';
import type { CardInvoiceRepository } from '../cards/manage-card-invoice.js';
import type { ForecastEventRepository } from '../forecasts/manage-forecast-event.js';
import type { RecurrenceRuleRepository } from '../forecasts/manage-recurrence-rule.js';
import type { GoalRepository } from '../goals/manage-goal.js';
import type { Clock } from '../ports/clock.js';

export const DEFAULT_NOTIFICATION_PAGE_SIZE = 20;
export const MAX_NOTIFICATION_PAGE_SIZE = 100;

/** Position after one notification, newest first. */
export type NotificationCursor = Readonly<{ createdAt: Date; id: string }>;

/** Owner-scoped reads and the only change a user makes: unread to read. */
export interface NotificationCenterRepository {
  /** Newest first, then by descending id. */
  listForOwner(
    query: Readonly<{
      ownerId: string;
      unreadOnly: boolean;
      after: NotificationCursor | null;
      limit: number;
    }>,
  ): Promise<readonly Notification[]>;
  countUnreadForOwner(ownerId: string): Promise<number>;
  findByIdForOwner(id: string, ownerId: string): Promise<Notification | null>;
  /** Keeps the first reading instant. Null when it is not the owner's. */
  markReadForOwner(
    id: string,
    ownerId: string,
    readAt: Date,
  ): Promise<Notification | null>;
}

/** Another user's notification and a missing one are the same (INV-036). */
export class NotificationNotFoundError extends Error {
  public constructor() {
    super('Owned notification was not found.');
    this.name = 'NotificationNotFoundError';
  }
}

export class InvalidNotificationCursorError extends Error {
  public constructor() {
    super('The cursor is not valid.');
    this.name = 'InvalidNotificationCursorError';
  }
}

export type NotificationPage = Readonly<{
  items: readonly Notification[];
  /** Opaque; null on the last page. */
  nextCursor: string | null;
}>;

export class ListNotificationsUseCase {
  public constructor(
    private readonly notifications: Pick<
      NotificationCenterRepository,
      'listForOwner'
    >,
  ) {}

  public async execute(
    query: Readonly<{
      actorId: string;
      unreadOnly?: boolean | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    }>,
  ): Promise<NotificationPage> {
    const limit = query.limit ?? DEFAULT_NOTIFICATION_PAGE_SIZE;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_NOTIFICATION_PAGE_SIZE
    ) {
      throw new RangeError('The page size is out of range.');
    }
    const found = await this.notifications.listForOwner({
      after: query.cursor === undefined ? null : decodeCursor(query.cursor),
      limit: limit + 1,
      ownerId: query.actorId,
      unreadOnly: query.unreadOnly ?? false,
    });
    const items = found.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        found.length > limit && last !== undefined ? encodeCursor(last) : null,
    };
  }
}

export class CountUnreadNotificationsUseCase {
  public constructor(
    private readonly notifications: Pick<
      NotificationCenterRepository,
      'countUnreadForOwner'
    >,
  ) {}

  public execute(actorId: string): Promise<number> {
    return this.notifications.countUnreadForOwner(actorId);
  }
}

export class MarkNotificationReadUseCase {
  public constructor(
    private readonly notifications: Pick<
      NotificationCenterRepository,
      'markReadForOwner'
    >,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: Readonly<{ actorId: string; notificationId: string }>,
  ): Promise<Notification> {
    const notification = await this.notifications.markReadForOwner(
      command.notificationId,
      command.actorId,
      this.clock.now(),
    );
    if (notification === null) throw new NotificationNotFoundError();
    return notification;
  }
}

/** The public owned finder of each source module; nothing else is read. */
export type NotificationTargetSources = Readonly<{
  accounts: Pick<AccountRepository, 'findByIdForOwner'>;
  cards: Pick<CreditCardRepository, 'findByIdForOwner'>;
  invoices: Pick<CardInvoiceRepository, 'findForCard'>;
  recurrences: Pick<RecurrenceRuleRepository, 'findByIdForOwner'>;
  events: Pick<ForecastEventRepository, 'findByIdForOwner'>;
  goals: Pick<GoalRepository, 'findByIdForOwner'>;
}>;

/** Identifiers that build the link, in the terms of the public API. */
export type NotificationTarget =
  | Readonly<{ kind: 'account'; accountId: string }>
  | Readonly<{ kind: 'card_invoice'; cardId: string; closesOn: string }>
  | Readonly<{
      kind: 'recurrence_occurrence';
      ruleId: string;
      scheduledOn: string;
      /** Null when the rule no longer projects this date. */
      occurrenceId: string | null;
    }>
  | Readonly<{ kind: 'forecast_event'; eventId: string; occurrenceId: string }>
  | Readonly<{ kind: 'goal'; goalId: string }>
  /** The access and security page of the user; it names no event. */
  | Readonly<{ kind: 'security' }>;

/** `unavailable` does not say what the record was, nor why (ADR-054). */
export type NotificationTargetResult =
  | Readonly<{ status: 'available'; target: NotificationTarget }>
  | Readonly<{ status: 'unavailable' }>;

/** Authorizes the source again on every opening. It changes nothing. */
export class OpenNotificationTargetUseCase {
  public constructor(
    private readonly notifications: Pick<
      NotificationCenterRepository,
      'findByIdForOwner'
    >,
    private readonly sources: NotificationTargetSources,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; notificationId: string }>,
  ): Promise<NotificationTargetResult> {
    const notification = await this.notifications.findByIdForOwner(
      query.notificationId,
      query.actorId,
    );
    if (notification === null) throw new NotificationNotFoundError();
    const target = await this.resolve(notification.source, query.actorId);
    return target === null
      ? { status: 'unavailable' }
      : { status: 'available', target };
  }

  private async resolve(
    source: NotificationSource,
    ownerId: string,
  ): Promise<NotificationTarget | null> {
    switch (source.kind) {
      case 'account': {
        const account = await this.sources.accounts.findByIdForOwner(
          source.accountId,
          ownerId,
        );
        return account === null || account.lifecycle === 'trashed'
          ? null
          : { accountId: account.id, kind: source.kind };
      }
      case 'card_invoice': {
        const card = await this.sources.cards.findByIdForOwner(
          source.cardId,
          ownerId,
        );
        if (card === null) return null;
        const closesOn = source.closesOn.toString();
        const invoice = await this.sources.invoices.findForCard(
          card.id,
          closesOn,
          ownerId,
        );
        return invoice === null
          ? null
          : { cardId: card.id, closesOn, kind: source.kind };
      }
      case 'recurrence_occurrence': {
        const rule = await this.sources.recurrences.findByIdForOwner(
          source.ruleId,
          ownerId,
        );
        if (rule === null || rule.lifecycle === 'trashed') return null;
        const occurrence = resolveCurrentOccurrence(
          rule,
          rule.id,
          source.scheduledOn,
        );
        return {
          kind: source.kind,
          occurrenceId:
            occurrence?.ruleVersion == null
              ? null
              : encodeRecurrenceOccurrenceId(
                  rule.id,
                  occurrence.ruleVersion,
                  source.scheduledOn,
                ),
          ruleId: rule.id,
          scheduledOn: source.scheduledOn.toString(),
        };
      }
      case 'forecast_event': {
        const event = await this.sources.events.findByIdForOwner(
          source.eventId,
          ownerId,
        );
        return event === null || event.lifecycle === 'trashed'
          ? null
          : {
              eventId: event.id,
              kind: source.kind,
              occurrenceId: encodeEventOccurrenceId(event.id),
            };
      }
      case 'goal': {
        const goal = await this.sources.goals.findByIdForOwner(
          source.goalId,
          ownerId,
        );
        return goal === null ? null : { goalId: goal.id, kind: source.kind };
      }
      case 'security_event':
        // No record of another module is behind it, and the page is its own.
        return { kind: 'security' };
    }
  }
}

const CURSOR =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)~([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;

function encodeCursor(notification: Notification): string {
  return `${notification.createdAt.toISOString()}~${notification.id}`;
}

function decodeCursor(value: string): NotificationCursor {
  const [, instant = '', id = ''] = CURSOR.exec(value) ?? [];
  const createdAt = new Date(instant);
  // PostgreSQL has no year 0, and nothing was created before 1970. The
  // comparison is also false for an invalid date.
  if (id === '' || !(createdAt.getTime() >= 0))
    throw new InvalidNotificationCursorError();
  return { createdAt, id };
}

import {
  Account,
  AccountType,
  CardCycleSchedule,
  CardInvoice,
  CivilDate,
  CreditCard,
  Currency,
  ForecastEvent,
  Goal,
  Money,
  RecurrenceRule,
  type Notification,
  type NotificationSource,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  InvalidNotificationCursorError,
  ListNotificationsUseCase,
  MarkNotificationReadUseCase,
  NotificationNotFoundError,
  OpenNotificationTargetUseCase,
  type NotificationCursor,
  type NotificationTargetSources,
} from './notification-center.js';

const ownerId = 'owner-id';
const id = (last: number): string =>
  `018f2f6e-7c1a-4b3e-9f00-00000000000${String(last)}`;
const createdAt = new Date('2026-11-30T12:00:00.000Z');
const later = new Date('2026-12-01T12:00:00.000Z');
const brl = Currency.create('BRL', 2);
const d = (value: string): CivilDate => CivilDate.parse(value);

function notification(source: NotificationSource, number = 9): Notification {
  return {
    createdAt,
    id: id(number),
    ownerId,
    readAt: null,
    referenceDate: d('2026-12-05'),
    source,
    trigger: 'balance_negative',
    type: 'negative_balance',
  };
}

const terms = {
  accountId: null,
  amount: Money.fromDecimal('50.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  description: 'Descrição privada',
  kind: 'expense',
  mandatory: true,
  subcategoryId: null,
} as const;

function records(): {
  account: Account;
  rule: RecurrenceRule;
  event: ForecastEvent;
  sources: NotificationTargetSources;
} {
  const account = Account.create({
    color: null,
    createdAt,
    description: null,
    icon: null,
    id: id(1),
    initialBalance: Money.fromDecimal('0.00', brl),
    institution: null,
    name: 'Conta privada',
    ownerId,
    type: AccountType.create('checking-account'),
  });
  const card = CreditCard.create({
    brand: 'Visa',
    closingDay: 28,
    createdAt,
    dueDay: 7,
    id: id(2),
    limit: Money.fromDecimal('3500.00', brl),
    name: 'Cartão',
    ownerId,
    paymentAccountId: account.id,
  });
  const invoice = CardInvoice.form({
    cardId: card.id,
    closingBoundary: 'next-cycle',
    createdAt,
    currency: brl,
    cycle: CardCycleSchedule.create({
      closingBoundary: 'next-cycle',
      closingDay: 28,
      dueDay: 7,
    }).cycleFor(d('2026-12-20'), () => false),
    holidayDatasetVersion: 'v1',
    id: id(3),
    ownerId,
    timeZone: 'America/Sao_Paulo',
  });
  const rule = RecurrenceRule.create({
    createdAt,
    id: id(4),
    ownerId,
    startOn: d('2026-12-05'),
    terms: {
      ...terms,
      customUnit: null,
      endOn: null,
      frequency: 'monthly',
      intervalCount: 1,
      missingDayPolicy: 'last-valid-day',
      occurrenceCount: null,
    },
    timeZone: 'America/Sao_Paulo',
  });
  const event = ForecastEvent.create({
    createdAt,
    due: { at: null, on: d('2026-12-10') },
    id: id(5),
    ownerId,
    terms,
    timeZone: 'America/Sao_Paulo',
    today: d('2026-11-30'),
  });
  const goal = Goal.create({
    createdAt,
    deadline: d('2026-12-31'),
    id: id(6),
    initialAmount: null,
    links: [],
    mode: 'free',
    name: 'Meta privada',
    ownerId,
    target: Money.fromDecimal('500.00', brl),
  });
  const owned =
    <Item extends Readonly<{ id: string }>>(item: Item) =>
    (itemId: string, owner: string): Promise<Item | null> =>
      Promise.resolve(itemId === item.id && owner === ownerId ? item : null);
  return {
    account,
    event,
    rule,
    sources: {
      accounts: { findByIdForOwner: owned(account) },
      cards: { findByIdForOwner: owned(card) },
      events: { findByIdForOwner: owned(event) },
      goals: { findByIdForOwner: owned(goal) },
      invoices: {
        findForCard: (cardId, closesOn, owner) =>
          Promise.resolve(
            cardId === card.id && closesOn === '2026-12-28' && owner === ownerId
              ? {
                  invoice,
                  purchaseCount: 0,
                  purchasesTotal: Money.fromMinorUnits(0n, brl),
                  settledTotal: Money.fromMinorUnits(0n, brl),
                }
              : null,
          ),
      },
      recurrences: { findByIdForOwner: owned(rule) },
    },
  };
}

function open(
  source: NotificationSource,
  sources: NotificationTargetSources,
  actorId = ownerId,
): ReturnType<OpenNotificationTargetUseCase['execute']> {
  const stored = notification(source);
  return new OpenNotificationTargetUseCase(
    {
      findByIdForOwner: (notificationId, owner) =>
        Promise.resolve(
          notificationId === stored.id && owner === ownerId ? stored : null,
        ),
    },
    sources,
  ).execute({ actorId, notificationId: stored.id });
}

describe('OpenNotificationTargetUseCase', () => {
  const available: readonly [NotificationSource, object][] = [
    [{ accountId: id(1), kind: 'account' }, { accountId: id(1) }],
    [
      { cardId: id(2), closesOn: d('2026-12-28'), kind: 'card_invoice' },
      { cardId: id(2), closesOn: '2026-12-28' },
    ],
    [
      {
        kind: 'recurrence_occurrence',
        ruleId: id(4),
        scheduledOn: d('2026-12-05'),
      },
      {
        occurrenceId: `r.${id(4)}.1.2026-12-05`,
        ruleId: id(4),
        scheduledOn: '2026-12-05',
      },
    ],
    [
      {
        kind: 'recurrence_occurrence',
        ruleId: id(4),
        scheduledOn: d('2026-12-06'),
      },
      { occurrenceId: null, ruleId: id(4), scheduledOn: '2026-12-06' },
    ],
    [
      { eventId: id(5), kind: 'forecast_event' },
      { eventId: id(5), occurrenceId: `e.${id(5)}` },
    ],
    [{ goalId: id(6), kind: 'goal' }, { goalId: id(6) }],
  ];

  it('leads a security notice to the security page, without identifiers', async () => {
    const source: NotificationSource = {
      kind: 'security_event',
      securityEventId: id(8),
    };
    await expect(open(source, records().sources)).resolves.toEqual({
      status: 'available',
      target: { kind: 'security' },
    });
    await expect(
      open(source, records().sources, 'another-owner'),
    ).rejects.toBeInstanceOf(NotificationNotFoundError);
  });

  it.each(available)('resolves %j to identifiers', async (source, ids) => {
    await expect(open(source, records().sources)).resolves.toEqual({
      status: 'available',
      target: { kind: source.kind, ...ids },
    });
  });

  const missing: readonly NotificationSource[] = [
    { accountId: id(7), kind: 'account' },
    { cardId: id(7), closesOn: d('2026-12-28'), kind: 'card_invoice' },
    { cardId: id(2), closesOn: d('2026-11-28'), kind: 'card_invoice' },
    {
      kind: 'recurrence_occurrence',
      ruleId: id(7),
      scheduledOn: d('2026-12-05'),
    },
    { eventId: id(7), kind: 'forecast_event' },
    { goalId: id(7), kind: 'goal' },
  ];

  it.each(missing)('says only unavailable for missing %j', async (source) => {
    await expect(open(source, records().sources)).resolves.toEqual({
      status: 'unavailable',
    });
  });

  it('hides a trashed record and links to it again once restored', async () => {
    const { account, event, rule, sources } = records();
    account.moveToTrash(later);
    event.trash(later);
    rule.trash(later);
    for (const [source] of available.filter(([source]) =>
      ['account', 'forecast_event', 'recurrence_occurrence'].includes(
        source.kind,
      ),
    )) {
      await expect(open(source, sources)).resolves.toEqual({
        status: 'unavailable',
      });
    }
    account.restoreFromTrash(later);
    await expect(
      open({ accountId: id(1), kind: 'account' }, sources),
    ).resolves.toMatchObject({ status: 'available' });
  });

  it("answers another user's notification as missing", async () => {
    await expect(
      open(
        { accountId: id(1), kind: 'account' },
        records().sources,
        'other-owner',
      ),
    ).rejects.toBeInstanceOf(NotificationNotFoundError);
  });
});

describe('ListNotificationsUseCase', () => {
  const source: NotificationSource = { accountId: id(1), kind: 'account' };

  it('pages with a cursor on the last item returned', async () => {
    const positions: (NotificationCursor | null)[] = [];
    const useCase = new ListNotificationsUseCase({
      listForOwner: (query) => {
        positions.push(query.after);
        return Promise.resolve(
          [3, 2, 1]
            .map((number) => notification(source, number))
            .slice(0, query.after === null ? query.limit : 1),
        );
      },
    });
    const first = await useCase.execute({ actorId: ownerId, limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual([id(3), id(2)]);
    const second = await useCase.execute({
      actorId: ownerId,
      cursor: first.nextCursor ?? '',
      limit: 2,
    });
    expect(second.nextCursor).toBeNull();
    expect(positions).toEqual([null, { createdAt, id: id(2) }]);
  });

  it.each([
    // PostgreSQL has no year 0.
    '0000-01-01T00:00:00.000Z~018f2f6e-7c1a-4b3e-9f00-000000000001',
    '',
    'x',
    `2026-13-01T00:00:00.000Z~${id(1)}`,
    `~${id(1)}`,
  ])('refuses the cursor %j', async (cursor) => {
    await expect(
      new ListNotificationsUseCase({
        listForOwner: () => Promise.resolve([]),
      }).execute({ actorId: ownerId, cursor }),
    ).rejects.toBeInstanceOf(InvalidNotificationCursorError);
  });
});

describe('MarkNotificationReadUseCase', () => {
  it('fails when the notification is not of the actor', async () => {
    await expect(
      new MarkNotificationReadUseCase(
        { markReadForOwner: () => Promise.resolve(null) },
        { now: () => later },
      ).execute({ actorId: ownerId, notificationId: id(1) }),
    ).rejects.toBeInstanceOf(NotificationNotFoundError);
  });
});

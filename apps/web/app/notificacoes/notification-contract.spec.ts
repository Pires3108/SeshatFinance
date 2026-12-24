import { describe, expect, it } from 'vitest';

import {
  appendNotifications,
  formatReferenceDate,
  notificationListPath,
  notificationText,
  notificationTypeLabel,
  parseDestination,
  parseNotificationPage,
  parseUnreadCount,
  suggestsPasswordReset,
  unreadSummary,
  type NotificationItem,
} from './notification-contract';

const id = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
const otherId = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';
const item: NotificationItem = {
  createdAt: '2026-12-22T12:00:00.000Z',
  id,
  readAt: null,
  referenceDate: '2026-12-22',
  trigger: 'obligation_overdue',
  type: 'obligation',
};

describe('notification text', () => {
  it.each([
    ['balance_negative', 'O saldo de uma conta ficou negativo em 22/12/2026.'],
    ['invoice_closing_soon', 'Uma fatura de cartão fecha em 22/12/2026.'],
    ['invoice_due_soon', 'Uma fatura de cartão vence em 22/12/2026.'],
    ['obligation_due_soon', 'Uma obrigação vence em 22/12/2026.'],
    ['obligation_overdue', 'Uma obrigação venceu em 22/12/2026.'],
    ['goal_deadline_soon', 'O prazo de uma meta termina em 22/12/2026.'],
    ['password_changed', 'A senha da sua conta foi alterada em 22/12/2026.'],
    [
      'all_sessions_revoked',
      'Todas as sessões da sua conta foram encerradas em 22/12/2026.',
    ],
  ])('has one fixed text for %s', (trigger, text) => {
    expect(notificationText({ ...item, trigger })).toBe(text);
  });

  it.each(['card_blocked', 'constructor', '__proto__', ''])(
    'degrades to a neutral text for the unknown trigger "%s"',
    (trigger) => {
      expect(notificationText({ ...item, trigger })).toBe(
        'Há uma notificação sobre um dos seus registros, com data de 22/12/2026.',
      );
      expect(notificationTypeLabel(trigger)).toBe('Notificação');
      expect(suggestsPasswordReset(trigger)).toBe(false);
    },
  );

  it('names the security type and says what to do about an access change', () => {
    expect(notificationTypeLabel('security')).toBe('Segurança');
    expect(suggestsPasswordReset('password_changed')).toBe(true);
    expect(suggestsPasswordReset('all_sessions_revoked')).toBe(true);
    expect(suggestsPasswordReset('balance_negative')).toBe(false);
  });

  it('omits a date it cannot read', () => {
    expect(notificationText({ ...item, referenceDate: 'amanhã' })).toBe(
      'Há uma notificação sobre um dos seus registros.',
    );
  });

  it('keeps the civil day whatever the time zone', () => {
    const previous = process.env.TZ;
    try {
      for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
        process.env.TZ = zone;
        expect(formatReferenceDate('2027-01-01')).toBe('01/01/2027');
      }
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it('counts unread notifications in words', () => {
    expect([0, 1, 12].map(unreadSummary)).toEqual([
      'Nenhuma notificação não lida.',
      '1 notificação não lida.',
      '12 notificações não lidas.',
    ]);
  });
});

describe('notification page', () => {
  it('keeps only the known fields and any type or trigger', () => {
    const future = { ...item, trigger: 'new_trigger', type: 'security' };
    expect(
      parseNotificationPage({
        items: [{ ...future, accountName: 'Conta sintética' }],
        nextCursor: 'next',
      }),
    ).toEqual({ items: [future], nextCursor: 'next' });
  });

  it.each([
    null,
    [],
    { items: [item] },
    { items: [{ ...item, id: 'x' }], nextCursor: null },
    { items: [{ ...item, createdAt: 'ontem' }], nextCursor: null },
    { items: [{ ...item, readAt: undefined }], nextCursor: null },
  ])('refuses an unexpected response (%#)', (value) => {
    expect(parseNotificationPage(value)).toBeNull();
  });

  it('builds the address of a page with the same filter', () => {
    expect(notificationListPath('all', null)).toBe(
      '/api/notifications?limit=20',
    );
    expect(notificationListPath('unread', 'a:b~c')).toBe(
      '/api/notifications?limit=20&unread=true&cursor=a%3Ab%7Ec',
    );
  });

  it('appends a page without repeating an item', () => {
    const other = { ...item, id: otherId };
    expect(appendNotifications([item], [item, other])).toEqual([item, other]);
  });

  it('reads the count only when it is a natural number', () => {
    expect(parseUnreadCount({ unread: 0 })).toBe(0);
    expect(parseUnreadCount({ unread: 7 })).toBe(7);
    for (const value of [null, {}, { unread: -1 }, { unread: '3' }])
      expect(parseUnreadCount(value)).toBeNull();
  });
});

describe('notification destination', () => {
  it.each([
    [{ accountId: id, kind: 'account' }, `/contas/${id}`],
    [{ goalId: id, kind: 'goal' }, `/metas#${id}`],
    [{ cardId: id, closesOn: '2026-12-22', kind: 'card_invoice' }, '/cartoes'],
    [
      { eventId: id, kind: 'forecast_event', occurrenceId: 'x' },
      '/previsoes/eventos',
    ],
    [
      {
        kind: 'recurrence_occurrence',
        occurrenceId: null,
        ruleId: id,
        scheduledOn: '2026-12-22',
      },
      '/previsoes',
    ],
    [{ kind: 'security' }, '/seguranca'],
  ])('leads to the page of the kind (%#)', (target, href) => {
    expect(parseDestination({ status: 'available', target })).toEqual({
      href,
      status: 'available',
    });
  });

  it('carries nothing about a record that is unavailable', () => {
    expect(
      parseDestination({ status: 'unavailable', target: { kind: 'goal' } }),
    ).toEqual({ status: 'unavailable' });
  });

  it.each([
    null,
    { status: 'available' },
    { status: 'available', target: { kind: 'loan', loanId: id } },
    { status: 'available', target: { accountId: '../sair', kind: 'account' } },
    { status: 'other' },
  ])('refuses what it cannot follow (%#)', (value) => {
    expect(parseDestination(value)).toBeNull();
  });
});

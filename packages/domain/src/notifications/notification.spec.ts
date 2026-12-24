import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import {
  changedNotificationTypes,
  createNotificationMark,
  decodeNotificationSource,
  defaultNotificationPreferences,
  encodeNotificationSource,
  InvalidNotificationError,
  noticeTypes,
  notificationTypes,
  silentNotificationPreferences,
  type NotificationSource,
} from './notification.js';

const id = '018f2f6e-7c1a-4b3e-9f00-000000000001';
const date = CivilDate.parse('2026-12-22');
const createdAt = new Date('2026-12-22T12:00:00.000Z');

const sources: readonly [NotificationSource, string][] = [
  [{ accountId: id, kind: 'account' }, id],
  [{ goalId: id, kind: 'goal' }, id],
  [{ eventId: id, kind: 'forecast_event' }, id],
  [{ kind: 'security_event', securityEventId: id }, id],
  [{ cardId: id, closesOn: date, kind: 'card_invoice' }, `${id}.2026-12-22`],
  [
    { kind: 'recurrence_occurrence', ruleId: id, scheduledOn: date },
    `${id}.2026-12-22`,
  ],
];

describe('notification source', () => {
  it.each(sources)('round-trips %j as identifiers only', (source, sourceId) => {
    const reference = encodeNotificationSource(source);
    expect(reference).toEqual({ sourceId, sourceType: source.kind });
    expect(decodeNotificationSource(reference)).toEqual(source);
  });

  it.each([
    ['account', 'Conta corrente'],
    ['account', id.toUpperCase()],
    ['account', `${id}.2026-12-22`],
    ['card_invoice', id],
    ['card_invoice', `${id}.2026-02-30`],
    ['card_invoice', `${id}.2026-12-22.x`],
    ['security_event', `${id}.2026-12-22`],
    ['transaction', id],
  ])('refuses %s %s', (sourceType, sourceId) => {
    expect(() => decodeNotificationSource({ sourceId, sourceType })).toThrow();
  });
});

describe('notification mark', () => {
  const input = {
    createdAt,
    id,
    ownerId: id,
    referenceDate: date,
    source: { accountId: id, kind: 'account' },
    trigger: 'balance_negative',
  } as const;

  it('is pending with the type on and suppressed with it off', () => {
    expect(
      createNotificationMark(input, defaultNotificationPreferences),
    ).toMatchObject({ state: 'pending', type: 'negative_balance' });
    expect(
      createNotificationMark(input, {
        enabled: {
          ...defaultNotificationPreferences.enabled,
          negative_balance: false,
        },
        version: 2,
      }),
    ).toMatchObject({ state: 'suppressed' });
  });

  it.each(['password_changed', 'all_sessions_revoked'] as const)(
    'is always pending for %s, whatever the preferences',
    (trigger) => {
      const security = {
        ...input,
        source: { kind: 'security_event', securityEventId: id },
        trigger,
      } as const;
      for (const preferences of [
        defaultNotificationPreferences,
        silentNotificationPreferences,
      ])
        expect(createNotificationMark(security, preferences)).toMatchObject({
          state: 'pending',
          type: 'security',
        });
      expect(() =>
        createNotificationMark(
          { ...input, trigger },
          defaultNotificationPreferences,
        ),
      ).toThrow(InvalidNotificationError);
    },
  );

  it('refuses a source of another type', () => {
    expect(() =>
      createNotificationMark(
        { ...input, source: { goalId: id, kind: 'goal' } },
        defaultNotificationPreferences,
      ),
    ).toThrow(InvalidNotificationError);
  });
});

describe('notification preferences', () => {
  it('have no switch for security', () => {
    expect(noticeTypes).toEqual([...notificationTypes, 'security']);
    expect(Object.keys(defaultNotificationPreferences.enabled).sort()).toEqual(
      [...notificationTypes].sort(),
    );
  });

  it('start with the four types on and list only what changed', () => {
    const { enabled } = defaultNotificationPreferences;
    expect(Object.values(enabled)).toEqual([true, true, true, true]);
    expect(changedNotificationTypes(enabled, enabled)).toEqual([]);
    expect(
      changedNotificationTypes(enabled, {
        ...enabled,
        card_invoice: false,
        goal: false,
      }),
    ).toEqual(['card_invoice', 'goal']);
  });
});

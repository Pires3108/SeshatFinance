import { describe, expect, it } from 'vitest';

import {
  notificationTypes,
  parsePreferences,
  sameTypes,
  typeCopy,
} from './notification-preferences-contract';

const types = {
  card_invoice: true,
  goal: false,
  negative_balance: true,
  obligation: true,
};

describe('notification preferences', () => {
  it('keeps the four types and the version only', () => {
    expect(parsePreferences({ security: true, types, version: 3 })).toEqual({
      types,
      version: 3,
    });
  });

  it.each([
    null,
    { types },
    { types, version: 0 },
    { types, version: '1' },
    { types: { ...types, goal: 'on' }, version: 1 },
    { types: { goal: true }, version: 1 },
  ])('refuses an unexpected response (%#)', (value) => {
    expect(parsePreferences(value)).toBeNull();
  });

  it('compares the choices, whatever the order', () => {
    expect(sameTypes(types, { ...types })).toBe(true);
    expect(sameTypes(types, { ...types, goal: true })).toBe(false);
  });

  it('names every type that can be switched off', () => {
    expect(notificationTypes.map((type) => typeCopy[type].label)).toEqual([
      'Saldo negativo',
      'Fatura de cartão',
      'Obrigação',
      'Meta',
    ]);
  });
});

import { describe, expect, it } from 'vitest';

import {
  closureOutcome,
  deviceLabel,
  formatInstant,
  parseActiveSessions,
} from './session-contract';

const item = {
  id: '6b0f6f0e-3c1d-4a52-9d55-0f3f5a1c2b01',
  device: { browser: 'chrome', operatingSystem: 'windows' },
  createdAt: '2026-12-22T15:00:00.000Z',
  lastSeenAt: '2026-12-22T15:20:00.000Z',
  current: true,
};

describe('active session contract', () => {
  it('keeps only the known fields', () => {
    expect(
      parseActiveSessions({
        items: [{ ...item, ip: '192.0.2.1', token: 'synthetic' }],
      }),
    ).toEqual([
      {
        id: item.id,
        browser: 'Chrome',
        operatingSystem: 'Windows',
        createdAt: item.createdAt,
        lastSeenAt: item.lastSeenAt,
        current: true,
      },
    ]);
    expect(parseActiveSessions({ items: [] })).toEqual([]);
  });

  it('shows an unknown family as unidentified, never as received', () => {
    const [session] =
      parseActiveSessions({
        items: [
          { ...item, device: { browser: 'raw agent', operatingSystem: null } },
        ],
      }) ?? [];
    expect(session).toMatchObject({ browser: null, operatingSystem: null });
  });

  it.each([
    ['no list', {}],
    ['null', null],
    ['an invalid id', { items: [{ ...item, id: '../all' }] }],
    ['an invalid date', { items: [{ ...item, lastSeenAt: 'ontem' }] }],
    ['no device', { items: [{ ...item, device: null }] }],
    ['no current flag', { items: [{ ...item, current: 'yes' }] }],
  ])('refuses a response with %s', (_label, value) => {
    expect(parseActiveSessions(value)).toBeNull();
  });

  it.each([
    ['Chrome', 'Windows', 'Chrome no Windows'],
    ['Safari', null, 'Safari em sistema não identificado'],
    [null, 'Linux', 'Navegador não identificado no Linux'],
    [null, null, 'Dispositivo não identificado'],
  ])('describes %s and %s', (browser, operatingSystem, label) => {
    expect(deviceLabel({ browser, operatingSystem })).toBe(label);
  });

  it('formats date and time in pt-BR', () => {
    expect(formatInstant(item.createdAt, 'America/Sao_Paulo')).toMatch(
      /^22\/12\/2026,? 12:00$/u,
    );
  });

  it.each([
    [204, false, 'closed'],
    [204, true, 'signed_out'],
    [401, true, 'expired'],
    [404, false, 'missing'],
    [403, false, 'failed'],
    [503, true, 'failed'],
  ])('reads status %i (ends current: %s) as %s', (status, ends, outcome) => {
    expect(closureOutcome(status, ends)).toBe(outcome);
  });
});

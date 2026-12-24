import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  InvalidOpaqueSessionError,
  OpaqueSessionService,
  OwnedSessionNotFoundError,
  SESSION_CLOCK_SKEW_TOLERANCE_MS,
  isSessionActive,
  type OpaqueSession,
  type OpaqueSessionRepository,
} from './opaque-session.js';
import type { SecurityEvent } from './security-event.js';
import { unidentifiedSessionDevice } from './session-device.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const createdAt = new Date('2026-09-29T12:00:00.000Z');
const userId = '00000000-0000-4000-8000-000000000002';
const correlationId = '00000000-0000-4000-8000-0000000000c1';
const session: OpaqueSession = {
  id: '00000000-0000-4000-8000-000000000001',
  userId,
  tokenHash: 'hash:raw-token',
  createdAt,
  lastSeenAt: createdAt,
  revokedAt: null,
  device: { browser: 'firefox', operatingSystem: 'linux' },
};

function after(milliseconds: number): Date {
  return new Date(createdAt.getTime() + milliseconds);
}

describe('opaque session limits', () => {
  it('expires at exactly 30 minutes without activity', () => {
    expect(isSessionActive(session, after(30 * MINUTE - 1))).toBe(true);
    expect(isSessionActive(session, after(30 * MINUTE))).toBe(false);
  });

  it('expires at exactly 12 hours despite recent activity', () => {
    const used = { ...session, lastSeenAt: after(12 * HOUR - MINUTE) };
    expect(isSessionActive(used, after(12 * HOUR - 1))).toBe(true);
    expect(isSessionActive(used, after(12 * HOUR))).toBe(false);
  });

  it('refuses a revoked session', () => {
    expect(
      isSessionActive({ ...session, revokedAt: createdAt }, createdAt),
    ).toBe(false);
  });

  it('accepts instants written by an instance whose clock is slightly ahead', () => {
    const tolerance = SESSION_CLOCK_SKEW_TOLERANCE_MS;
    expect(isSessionActive(session, after(-tolerance))).toBe(true);
    expect(isSessionActive(session, after(-tolerance - 1))).toBe(false);
    const touchedAhead = { ...session, lastSeenAt: after(MINUTE + tolerance) };
    expect(isSessionActive(touchedAhead, after(MINUTE))).toBe(true);
    expect(isSessionActive(touchedAhead, after(MINUTE - 1))).toBe(false);
  });
});

describe('OpaqueSessionService', () => {
  const create = vi.fn<OpaqueSessionRepository['create']>();
  const findByTokenHash = vi.fn<OpaqueSessionRepository['findByTokenHash']>();
  const touchIfActive = vi.fn<OpaqueSessionRepository['touchIfActive']>();
  const listActiveForUser =
    vi.fn<OpaqueSessionRepository['listActiveForUser']>();
  const revokeCurrent = vi.fn<OpaqueSessionRepository['revokeCurrent']>();
  const revokeOwned = vi.fn<OpaqueSessionRepository['revokeOwned']>();
  const revokeOthers = vi.fn<OpaqueSessionRepository['revokeOthers']>();
  const revokeAll = vi.fn<OpaqueSessionRepository['revokeAll']>();
  let now: Date;
  let generated: number;
  let service: OpaqueSessionService;

  beforeEach(() => {
    vi.resetAllMocks();
    findByTokenHash.mockResolvedValue(session);
    touchIfActive.mockResolvedValue(true);
    revokeOwned.mockResolvedValue(true);
    now = createdAt;
    generated = 0;
    service = new OpaqueSessionService(
      {
        ready: (): Promise<void> => Promise.resolve(),
        create,
        findByTokenHash,
        touchIfActive,
        listActiveForUser,
        revokeCurrent,
        revokeOwned,
        revokeOthers,
        revokeAll,
      },
      {
        generate: (): string => 'raw-token',
        hash: (token): string => `hash:${token}`,
      },
      { now: (): Date => now },
      { generate: (): string => `id-${String((generated += 1))}` },
      { currentCorrelationId: (): string => correlationId },
    );
  });

  function event(
    values: Pick<SecurityEvent, 'action' | 'sessionId'> &
      Partial<SecurityEvent>,
  ): SecurityEvent {
    return {
      id: 'id-1',
      userId,
      result: 'succeeded',
      occurredAt: now,
      correlationId,
      ...values,
    };
  }

  it('issues a session with its login event and without the raw token', async () => {
    const device = { browser: 'edge', operatingSystem: 'windows' } as const;
    expect(await service.issue(userId, device)).toEqual({
      token: 'raw-token',
      expiresAt: after(12 * HOUR),
    });
    expect(create).toHaveBeenCalledWith(
      {
        ...session,
        id: 'id-1',
        tokenHash: 'hash:raw-token',
        device,
      },
      event({ id: 'id-2', action: 'login', sessionId: 'id-1' }),
    );
    expect(JSON.stringify(create.mock.calls)).not.toContain('"raw-token"');
  });

  it('issues a session for an unidentified device', async () => {
    await service.issue(userId);
    expect(create.mock.calls[0]?.[0].device).toEqual(unidentifiedSessionDevice);
  });

  it('refuses a session revoked between the read and the touch', async () => {
    touchIfActive.mockResolvedValue(false);
    await expect(service.resolve('raw-token')).rejects.toBeInstanceOf(
      InvalidOpaqueSessionError,
    );
  });

  it('resolves until the inactivity limit read from the injected clock', async () => {
    now = after(30 * MINUTE - 1);
    await expect(service.resolve('raw-token')).resolves.toBe(userId);
    now = after(30 * MINUTE);
    await expect(service.resolve('raw-token')).rejects.toBeInstanceOf(
      InvalidOpaqueSessionError,
    );
    expect(touchIfActive).toHaveBeenCalledOnce();
  });

  it('lists the current session first and then the most recent activity', async () => {
    const listed = (id: string, minutes: number): OpaqueSession => ({
      ...session,
      id,
      lastSeenAt: after(minutes * MINUTE),
    });
    now = after(10 * MINUTE);
    listActiveForUser.mockResolvedValue([
      listed('older', 1),
      listed('newer', 9),
      listed(session.id, 0),
    ]);
    const sessions = await service.listActive('raw-token');
    expect(sessions.map(({ id, current }) => [id, current])).toEqual([
      [session.id, true],
      ['newer', false],
      ['older', false],
    ]);
    expect(Object.keys(sessions[0] ?? {}).sort()).toEqual([
      'createdAt',
      'current',
      'device',
      'id',
      'lastSeenAt',
    ]);
    expect(listActiveForUser).toHaveBeenCalledWith(userId, now);
  });

  it('closes one session of the authenticated user only', async () => {
    expect(await service.revokeOwnedSession('raw-token', 'other')).toEqual({
      current: false,
    });
    expect(revokeOwned).toHaveBeenCalledWith(
      session.id,
      'other',
      event({ action: 'session_revoked', sessionId: 'other' }),
    );
    expect(await service.revokeOwnedSession('raw-token', session.id)).toEqual({
      current: true,
    });
  });

  it('reports an unknown or foreign session as not found', async () => {
    revokeOwned.mockResolvedValue(false);
    await expect(
      service.revokeOwnedSession('raw-token', 'foreign'),
    ).rejects.toBeInstanceOf(OwnedSessionNotFoundError);
  });

  it('closes the others, all, or every session after a recovery', async () => {
    await service.revokeOtherSessions('raw-token');
    expect(revokeOthers).toHaveBeenCalledWith(
      session.id,
      event({ action: 'other_sessions_revoked', sessionId: null }),
    );
    await service.revokeAllSessions('raw-token');
    expect(revokeAll).toHaveBeenLastCalledWith(
      session.id,
      event({ id: 'id-2', action: 'all_sessions_revoked', sessionId: null }),
      expect.any(Function),
    );
    await service.revokeAllForUser(userId);
    expect(revokeAll).toHaveBeenLastCalledWith(
      null,
      event({
        id: 'id-3',
        action: 'recovery_sessions_revoked',
        sessionId: null,
      }),
      null,
    );
  });

  it('notifies that every session was closed, or that the password changed', async () => {
    let number = 0;
    const uuid = (value: number): string =>
      `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
    service = new OpaqueSessionService(
      {
        ready: (): Promise<void> => Promise.resolve(),
        create,
        findByTokenHash,
        touchIfActive,
        listActiveForUser,
        revokeCurrent,
        revokeOwned,
        revokeOthers,
        revokeAll,
      },
      { generate: (): string => 'raw-token', hash: (): string => 'hash' },
      { now: (): Date => now },
      { generate: (): string => uuid((number += 1)) },
      { currentCorrelationId: (): string => correlationId },
    );
    // Still the 28th in São Paulo, which is also used without a profile.
    now = new Date('2026-09-29T02:00:00.000Z');
    findByTokenHash.mockResolvedValue({
      ...session,
      createdAt: now,
      lastSeenAt: now,
    });
    for (const [close, trigger] of [
      [
        (): Promise<void> => service.revokeAllSessions('raw-token'),
        'all_sessions_revoked',
      ],
      [
        (): Promise<void> => service.revokeAllAfterPasswordChange(userId),
        'password_changed',
      ],
    ] as const) {
      await close();
      const [, changed, build] = revokeAll.mock.lastCall ?? [];
      for (const [timeZone, on] of [
        ['Asia/Tokyo', '2026-09-29'],
        ['America/Sao_Paulo', '2026-09-28'],
        [null, '2026-09-28'],
      ] as const) {
        const write = build?.(timeZone);
        expect(write?.mark).toMatchObject({
          createdAt: now,
          ownerId: userId,
          source: { kind: 'security_event', securityEventId: changed?.id },
          state: 'pending',
          trigger,
          type: 'security',
        });
        expect(write?.mark.referenceDate.toString()).toBe(on);
        expect(write?.deliveryJob).toMatchObject({
          kind: 'notification.deliver.v1',
          ownerId: userId,
          payload: { markId: write?.mark.id },
        });
      }
    }
  });

  it('signs out a known session and ignores an unknown token', async () => {
    await service.revoke('raw-token');
    expect(revokeCurrent).toHaveBeenCalledWith(
      session.id,
      event({ action: 'logout', sessionId: session.id }),
    );
    findByTokenHash.mockResolvedValue(null);
    await service.revoke('unknown');
    expect(revokeCurrent).toHaveBeenCalledOnce();
  });

  it('changes nothing when the requesting session expired', async () => {
    now = after(30 * MINUTE);
    for (const operation of [
      (): Promise<unknown> => service.listActive('raw-token'),
      (): Promise<unknown> => service.revokeOwnedSession('raw-token', 'other'),
      (): Promise<unknown> => service.revokeOtherSessions('raw-token'),
      (): Promise<unknown> => service.revokeAllSessions('raw-token'),
    ]) {
      await expect(operation()).rejects.toBeInstanceOf(
        InvalidOpaqueSessionError,
      );
    }
    expect(listActiveForUser).not.toHaveBeenCalled();
    expect(revokeOwned).not.toHaveBeenCalled();
    expect(revokeOthers).not.toHaveBeenCalled();
    expect(revokeAll).not.toHaveBeenCalled();
  });

  it('does not turn a storage failure into an invalid session', async () => {
    const failure = new Error('storage unavailable');
    findByTokenHash.mockRejectedValue(failure);
    await expect(service.listActive('raw-token')).rejects.toBe(failure);
  });
});

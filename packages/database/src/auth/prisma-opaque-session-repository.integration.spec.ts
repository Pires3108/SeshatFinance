import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  InvalidOpaqueSessionError,
  type OpaqueSession,
  type SecurityEvent,
  type SecurityEventAction,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaOpaqueSessionRepository } from './prisma-opaque-session-repository.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const uniqueViolation = /unique constraint/iu;
const at = new Date('2026-09-29T12:00:00.000Z');

function after(milliseconds: number): Date {
  return new Date(at.getTime() + milliseconds);
}

describe('PrismaOpaqueSessionRepository', () => {
  let connectionString: string;
  let sql: Client;
  let prisma: PrismaClient;
  let repository: PrismaOpaqueSessionRepository;
  let stop: (() => Promise<void>) | undefined;
  let userId: string;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    connectionString = container.getConnectionUri();
    sql = new Client({ connectionString });
    await sql.connect();
    for (const migration of [
      '20260929120000_create_user_sessions',
      '20261222150000_session_devices_and_security_events',
      '20261222190100_export_security_events',
    ]) {
      await sql.query(
        await readFile(
          new URL(
            `../../prisma/migrations/${migration}/migration.sql`,
            import.meta.url,
          ),
          'utf8',
        ),
      );
    }
    prisma = createPrismaClient(connectionString);
    repository = new PrismaOpaqueSessionRepository(prisma);
  }, 60_000);

  afterAll(async (): Promise<void> => {
    await prisma.$disconnect();
    await sql.end();
    await stop?.();
  });

  beforeEach(() => {
    userId = randomUUID();
  });

  function event(
    action: SecurityEventAction,
    occurredAt: Date,
    sessionId: string | null = null,
    owner = userId,
  ): SecurityEvent {
    return {
      id: randomUUID(),
      userId: owner,
      action,
      sessionId,
      result: 'succeeded',
      occurredAt,
      correlationId: null,
    };
  }

  async function createSession(
    values: Partial<OpaqueSession> = {},
  ): Promise<OpaqueSession> {
    const session: OpaqueSession = {
      id: randomUUID(),
      userId,
      tokenHash: randomUUID().replaceAll('-', '').repeat(2),
      createdAt: at,
      lastSeenAt: at,
      revokedAt: null,
      device: { browser: 'firefox', operatingSystem: 'linux' },
      ...values,
    };
    await repository.create(
      session,
      event('login', session.createdAt, session.id, session.userId),
    );
    return session;
  }

  async function stored(session: OpaqueSession): Promise<OpaqueSession | null> {
    return repository.findByTokenHash(session.tokenHash);
  }

  async function actions(owner = userId): Promise<readonly string[]> {
    const rows = await prisma.securityEvent.findMany({
      where: { userId: owner, action: { not: 'login' } },
      orderBy: { occurredAt: 'asc' },
    });
    return rows.map((row) => row.action);
  }

  it('stores the session with its login event, or neither', async () => {
    await repository.ready();
    const session = await createSession();
    expect(await stored(session)).toEqual(session);
    const login = await prisma.securityEvent.findMany({ where: { userId } });
    expect(login).toEqual([
      expect.objectContaining({
        action: 'login',
        sessionId: session.id,
        result: 'succeeded',
        occurredAt: at,
      }),
    ]);

    const rejected = {
      ...session,
      id: randomUUID(),
      tokenHash: 'f'.repeat(64),
    };
    await expect(
      repository.create(rejected, {
        ...event('login', at, rejected.id),
        id: login[0]?.id ?? '',
      }),
    ).rejects.toThrow();
    expect(await stored(rejected)).toBeNull();
  });

  it('keeps sessions without an identified device', async () => {
    const session = await createSession({
      device: { browser: null, operatingSystem: null },
    });
    expect((await stored(session))?.device).toEqual({
      browser: null,
      operatingSystem: null,
    });
  });

  it('refuses a device outside the closed lists', async () => {
    const session = await createSession();
    for (const column of ['browser', 'operating_system']) {
      await expect(
        sql.query(`UPDATE user_sessions SET ${column} = $1 WHERE id = $2`, [
          'Mozilla/5.0',
          session.id,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    }
  });

  it('touches and lists until exactly 30 minutes without activity', async () => {
    const limit = after(30 * MINUTE);
    const lastInstant = new Date(limit.getTime() - 1);
    const session = await createSession();
    expect(await repository.touchIfActive(session.id, limit)).toBe(false);
    expect(await repository.listActiveForUser(userId, limit)).toEqual([]);
    expect(
      await repository.listActiveForUser(userId, lastInstant),
    ).toHaveLength(1);
    expect(await repository.touchIfActive(session.id, lastInstant)).toBe(true);
  });

  it('touches and lists until exactly 12 hours after the login', async () => {
    const limit = after(12 * HOUR);
    const lastInstant = new Date(limit.getTime() - 1);
    const session = await createSession({
      lastSeenAt: after(12 * HOUR - MINUTE),
    });
    expect(await repository.touchIfActive(session.id, limit)).toBe(false);
    expect(await repository.listActiveForUser(userId, limit)).toEqual([]);
    expect(
      await repository.listActiveForUser(userId, lastInstant),
    ).toHaveLength(1);
    expect(await repository.touchIfActive(session.id, lastInstant)).toBe(true);
  });

  it('never moves the last activity backwards', async () => {
    const session = await createSession();
    expect(await repository.touchIfActive(session.id, after(3_000))).toBe(true);
    expect(await repository.touchIfActive(session.id, after(1_000))).toBe(true);
    expect((await stored(session))?.lastSeenAt).toEqual(after(3_000));
  });

  it('lists only open sessions of the user and no token hash', async () => {
    const session = await createSession();
    const revoked = await createSession();
    await repository.revokeOwned(
      session.id,
      revoked.id,
      event('session_revoked', at, revoked.id),
    );
    await createSession({ userId: randomUUID() });
    expect(await repository.listActiveForUser(userId, at)).toEqual([
      {
        id: session.id,
        createdAt: at,
        lastSeenAt: at,
        device: session.device,
      },
    ]);
  });

  it('closes one of two sessions once, with a single event', async () => {
    const closed = await createSession();
    const kept = await createSession();
    const request = event('session_revoked', after(1), closed.id);
    expect(await repository.revokeOwned(kept.id, closed.id, request)).toBe(
      true,
    );
    expect(
      await repository.revokeOwned(
        kept.id,
        closed.id,
        event('session_revoked', after(2), closed.id),
      ),
    ).toBe(true);
    expect((await stored(closed))?.revokedAt).toEqual(after(1));
    expect(await repository.touchIfActive(closed.id, after(3))).toBe(false);
    expect(await repository.touchIfActive(kept.id, after(3))).toBe(true);
    expect(await actions()).toEqual(['session_revoked']);
  });

  it('does not reveal nor close a session of another user', async () => {
    const owner = randomUUID();
    const foreign = await createSession({ userId: owner });
    const current = await createSession();
    expect(
      await repository.revokeOwned(
        current.id,
        foreign.id,
        event('session_revoked', at, foreign.id),
      ),
    ).toBe(false);
    expect(
      await repository.revokeOwned(
        current.id,
        randomUUID(),
        event('session_revoked', at),
      ),
    ).toBe(false);
    expect((await stored(foreign))?.revokedAt).toBeNull();
    expect(await actions()).toEqual([]);
    expect(await actions(owner)).toEqual([]);
  });

  it('closes an expired session for every instance without an event', async () => {
    const session = await createSession();
    const later = after(30 * MINUTE);
    const current = await createSession({
      createdAt: later,
      lastSeenAt: later,
    });
    expect(
      await repository.revokeOwned(
        current.id,
        session.id,
        event('session_revoked', later, session.id),
      ),
    ).toBe(true);
    expect((await stored(session))?.revokedAt).toEqual(later);
    expect(await actions()).toEqual([]);
  });

  it('closes the others and then all, recording only real changes', async () => {
    const current = await createSession();
    const remote = await createSession();
    const foreign = await createSession({ userId: randomUUID() });
    await repository.revokeOthers(
      current.id,
      event('other_sessions_revoked', after(1)),
    );
    await repository.revokeOthers(
      current.id,
      event('other_sessions_revoked', after(2)),
    );
    expect((await stored(current))?.revokedAt).toBeNull();
    expect((await stored(remote))?.revokedAt).toEqual(after(1));
    await repository.revokeAll(
      current.id,
      event('all_sessions_revoked', after(3)),
    );
    await repository.revokeAll(
      null,
      event('recovery_sessions_revoked', after(4)),
    );
    expect((await stored(current))?.revokedAt).toEqual(after(3));
    expect((await stored(foreign))?.revokedAt).toBeNull();
    expect(await actions()).toEqual([
      'other_sessions_revoked',
      'all_sessions_revoked',
    ]);
  });

  it('signs out once and ignores a repeated sign-out', async () => {
    const session = await createSession();
    for (const offset of [1, 2])
      await repository.revokeCurrent(
        session.id,
        event('logout', after(offset), session.id),
      );
    expect((await stored(session))?.revokedAt).toEqual(after(1));
    expect(await actions()).toEqual(['logout']);
  });

  it('undoes the revocation when its event cannot be stored', async () => {
    const session = await createSession();
    const acting = await createSession();
    const existing = await prisma.securityEvent.findFirstOrThrow({
      where: { userId },
    });
    const duplicate = {
      ...event('session_revoked', after(1), session.id),
      id: existing.id,
    };
    await expect(
      repository.revokeOwned(acting.id, session.id, duplicate),
    ).rejects.toThrow(uniqueViolation);
    await expect(repository.revokeOthers(acting.id, duplicate)).rejects.toThrow(
      uniqueViolation,
    );
    await expect(repository.revokeAll(acting.id, duplicate)).rejects.toThrow(
      uniqueViolation,
    );
    await expect(
      repository.revokeCurrent(session.id, duplicate),
    ).rejects.toThrow(uniqueViolation);
    expect((await stored(session))?.revokedAt).toBeNull();
    expect(await actions()).toEqual([]);
  });

  it('does not reopen a session when a touch waits for its revocation', async () => {
    const session = await createSession();
    const revoker = new Client({ connectionString });
    await revoker.connect();
    try {
      await revoker.query('BEGIN');
      await revoker.query(
        'UPDATE user_sessions SET revoked_at = $1 WHERE id = $2',
        [after(1), session.id],
      );
      const touch = repository.touchIfActive(session.id, after(2));
      await expect
        .poll(
          async () => {
            const waiting = await sql.query(
              "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%last_seen_at%'",
            );
            return waiting.rowCount;
          },
          { timeout: 4_000 },
        )
        .toBe(1);
      await revoker.query('COMMIT');
      expect(await touch).toBe(false);
    } finally {
      await revoker.end();
    }
    expect(await stored(session)).toMatchObject({
      lastSeenAt: at,
      revokedAt: after(1),
    });
  });

  type Closure = readonly [
    name: string,
    close: (acting: OpaqueSession, target: OpaqueSession) => Promise<unknown>,
  ];
  const closures: readonly Closure[] = [
    [
      'one',
      (acting, target) =>
        repository.revokeOwned(
          acting.id,
          target.id,
          event('session_revoked', after(2), target.id),
        ),
    ],
    [
      'the others',
      (acting) =>
        repository.revokeOthers(
          acting.id,
          event('other_sessions_revoked', after(2)),
        ),
    ],
    [
      'all',
      (acting) =>
        repository.revokeAll(
          acting.id,
          event('all_sessions_revoked', after(2)),
        ),
    ],
  ];

  it.each(closures)(
    'does not let a session closed meanwhile close %s',
    async (_name, close) => {
      const acting = await createSession();
      const target = await createSession();
      const revoker = new Client({ connectionString });
      await revoker.connect();
      try {
        await revoker.query('BEGIN');
        await revoker.query(
          'UPDATE user_sessions SET revoked_at = $1 WHERE id = $2',
          [after(1), acting.id],
        );
        const refused = expect(close(acting, target)).rejects.toBeInstanceOf(
          InvalidOpaqueSessionError,
        );
        await expect
          .poll(
            async () => {
              const waiting = await sql.query(
                "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'",
              );
              return waiting.rowCount;
            },
            { timeout: 4_000 },
          )
          .toBe(1);
        await revoker.query('COMMIT');
        await refused;
      } finally {
        await revoker.end();
      }
      expect((await stored(target))?.revokedAt).toBeNull();
      expect((await stored(acting))?.revokedAt).toEqual(after(1));
      expect(await actions()).toEqual([]);
    },
  );

  it.each(closures)(
    'lets only one of two sessions close %s at the same time',
    async (_name, close) => {
      for (let round = 0; round < 10; round += 1) {
        const first = await createSession();
        const second = await createSession();
        const before = (await actions()).length;
        const results = await Promise.allSettled([
          close(first, second),
          close(second, first),
        ]);
        const refused = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === 'rejected',
        );
        expect(refused).toHaveLength(1);
        expect(refused[0]?.reason).toBeInstanceOf(InvalidOpaqueSessionError);
        expect(await actions()).toHaveLength(before + 1);
        await repository.revokeAll(
          null,
          event('recovery_sessions_revoked', after(3)),
        );
      }
    },
  );

  it('records one event for simultaneous closings of the same session', async () => {
    const session = await createSession();
    const acting = await createSession();
    const results = await Promise.all(
      [1, 2, 3, 4].map((offset) =>
        repository.revokeOwned(
          acting.id,
          session.id,
          event('session_revoked', after(offset), session.id),
        ),
      ),
    );
    expect(results).toEqual([true, true, true, true]);
    expect(await actions()).toEqual(['session_revoked']);
  });

  it('refuses updates to security events and allows the retention purge', async () => {
    await createSession();
    await expect(
      sql.query(
        "UPDATE security_events SET action = 'logout' WHERE user_id = $1",
        [userId],
      ),
    ).rejects.toMatchObject({ code: '55000' });
    const purged = await sql.query(
      'DELETE FROM security_events WHERE user_id = $1',
      [userId],
    );
    expect(purged.rowCount).toBe(1);
  });

  it('has no column for a token, an address or a device in the events', async () => {
    const columns = await sql.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'security_events' ORDER BY column_name",
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'action',
      'correlation_id',
      'export_id',
      'id',
      'occurred_at',
      'result',
      'session_id',
      'user_id',
    ]);
  });
});

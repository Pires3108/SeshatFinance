import 'reflect-metadata';

import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  AuthenticateUserUseCase,
  OpaqueSessionService,
  SESSION_ABSOLUTE_LIMIT_MS,
  SESSION_CLOCK_SKEW_TOLERANCE_MS,
  SESSION_INACTIVITY_LIMIT_MS,
  type Clock,
  type OpaqueSessionRepository,
} from '@seshat/application';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { CryptoOpaqueSessionTokens } from '../src/auth/crypto-opaque-session-tokens.js';
import { LazyOpaqueSessionRepository } from '../src/auth/lazy-opaque-session-repository.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { CorrelationContext } from '../src/platform/correlation-context.js';
import { PrivacySafeLogger } from '../src/platform/privacy-safe-logger.js';
import { SystemIdentifierGenerator } from '../src/platform/system-identifier-generator.js';

const MINUTE = 60_000;
const start = new Date('2026-12-22T12:00:00.000Z');
const userAgent =
  'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';
const password = 'synthetic-password-for-tests';

class AdjustableClock implements Clock {
  private instant = start.getTime();

  public now(): Date {
    return new Date(this.instant);
  }

  /** Sets the clock to this many milliseconds after `start`. */
  public setTo(offset: number): void {
    this.instant = start.getTime() + offset;
  }
}

type Instance = Readonly<{
  application: NestFastifyApplication;
  clock: AdjustableClock;
}>;

type Session = Readonly<{ id: string; token: string; userId: string }>;

type Answer = Readonly<{
  statusCode: number;
  body: string;
  setCookie: string | undefined;
}>;

type EventRow = Readonly<{
  action: string;
  session_id: string | null;
  result: string;
  occurred_at: Date;
  correlation_id: string | null;
}>;

function at(offset: number): Date {
  return new Date(start.getTime() + offset);
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * US-091 (ADR-065). Two API instances share one PostgreSQL; each has its own
 * clock. The whole authentication use case is replaced, so the login lease,
 * lockout and origin limits are not exercised here. The session service is built
 * as in AppModule, except for the clock, which AppModule creates inline.
 */
describe('US-091 session management across two API instances', () => {
  let database: PostgresTestDatabase;
  let sql: Client;
  let first: Instance;
  let second: Instance;
  let userId: string;
  const logEntries: unknown[] = [];
  const issuedTokens: string[] = [];
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    process.env.DATABASE_URL = database.connectionString;
    sql = new Client({ connectionString: database.connectionString });
    await sql.connect();
    for (const migration of [
      '20260920040000_create_accounts',
      '20261015120000_add_account_agency',
      '20260921210000_create_financial_audit_events',
      '20261112120000_financial_audit_hash_chain',
      '20260929120000_create_user_sessions',
      '20261222150000_session_devices_and_security_events',
      '20260919210000_create_user_profiles',
      '20261222155000_create_background_jobs',
      '20261222170000_notifications',
      '20261222190100_export_security_events',
      '20261224110000_security_notices',
    ]) {
      await sql.query(
        await readFile(
          new URL(
            `../../../packages/database/prisma/migrations/${migration}/migration.sql`,
            import.meta.url,
          ),
          'utf8',
        ),
      );
    }
    first = await startInstance();
    second = await startInstance();
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await first.application.close();
    await second.application.close();
    await sql.end();
    await database.stop();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  beforeEach((): void => {
    userId = randomUUID();
    setClocks(0);
  });

  async function startInstance(): Promise<Instance> {
    const clock = new AdjustableClock();
    const identities: Pick<AuthenticateUserUseCase, 'executeWith'> = {
      // The synthetic address carries the user id.
      executeWith: (command, onAuthenticated) =>
        onAuthenticated({ userId: command.email.split('@')[0] ?? '' }),
    };
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthenticateUserUseCase)
      .useValue(identities)
      .overrideProvider(OpaqueSessionService)
      .useFactory({
        inject: [LazyOpaqueSessionRepository, CorrelationContext],
        factory: (
          sessions: OpaqueSessionRepository,
          correlation: CorrelationContext,
        ): OpaqueSessionService =>
          new OpaqueSessionService(
            sessions,
            new CryptoOpaqueSessionTokens(),
            clock,
            new SystemIdentifierGenerator(),
            {
              currentCorrelationId: (): string | null =>
                correlation.getCorrelationId() ?? null,
            },
          ),
      })
      .compile();
    const application = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    const capture = (...entry: unknown[]): void => {
      logEntries.push(entry);
    };
    Object.defineProperty(application.get(PrivacySafeLogger), 'logger', {
      value: {
        info: capture,
        error: capture,
        warn: capture,
        debug: capture,
        trace: capture,
      },
    });
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
    return { application, clock };
  }

  function setClocks(offset: number): void {
    first.clock.setTo(offset);
    second.clock.setTo(offset);
  }

  async function login(instance: Instance, owner = userId): Promise<Session> {
    const response = await instance.application.inject({
      method: 'POST',
      url: '/api/v1/auth/sessions',
      headers: { 'user-agent': userAgent },
      payload: { email: `${owner}@example.test`, password },
    });
    expect(response.statusCode).toBe(204);
    const token = /^__Host-seshat_session=([A-Za-z0-9_-]{43});/u.exec(
      response.headers['set-cookie']?.toString() ?? '',
    )?.[1];
    if (token === undefined) throw new Error('Login returned no session.');
    issuedTokens.push(token);
    const stored = await sql.query<{ id: string }>(
      'SELECT id FROM user_sessions WHERE token_hash = $1',
      [hash(token)],
    );
    const id = stored.rows[0]?.id;
    if (id === undefined) throw new Error('Session was not stored.');
    return { id, token, userId: owner };
  }

  async function call(
    instance: Instance,
    method: 'GET' | 'DELETE',
    url: string,
    session: Session,
    correlationId: string = randomUUID(),
  ): Promise<Answer> {
    const response = await instance.application.inject({
      method,
      url: `/api/v1${url}`,
      headers: {
        cookie: `__Host-seshat_session=${session.token}`,
        'user-agent': userAgent,
        'x-correlation-id': correlationId,
      },
    });
    return {
      statusCode: response.statusCode,
      body: response.body,
      setCookie: response.headers['set-cookie']?.toString(),
    };
  }

  /** The status of a protected resource that is not a session route. */
  async function access(instance: Instance, session: Session): Promise<number> {
    return (await call(instance, 'GET', '/accounts', session)).statusCode;
  }

  async function events(owner = userId): Promise<readonly EventRow[]> {
    const result = await sql.query<EventRow>(
      `SELECT action, session_id, result, occurred_at, correlation_id
       FROM security_events WHERE user_id = $1 ORDER BY occurred_at, action`,
      [owner],
    );
    return result.rows;
  }

  async function closures(
    owner = userId,
  ): Promise<readonly Pick<EventRow, 'action' | 'session_id'>[]> {
    return (await events(owner))
      .filter((event) => event.action !== 'login')
      .map(({ action, session_id }) => ({ action, session_id }));
  }

  async function stored(
    session: Session,
  ): Promise<Readonly<{ last_seen_at: Date; revoked_at: Date | null }>> {
    const result = await sql.query<{
      last_seen_at: Date;
      revoked_at: Date | null;
    }>('SELECT last_seen_at, revoked_at FROM user_sessions WHERE id = $1', [
      session.id,
    ]);
    const row = result.rows[0];
    if (row === undefined) throw new Error('Session was not stored.');
    return row;
  }

  async function waitForBlockedStatements(count: number): Promise<void> {
    await expect
      .poll(
        async () => {
          const waiting = await sql.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          return waiting.rowCount;
        },
        { timeout: 4_000 },
      )
      .toBe(count);
  }

  it('Gherkin 1: closing one of two sessions denies only that one, on every instance', async () => {
    const kept = await login(first);
    const closed = await login(second);
    for (const session of [kept, closed])
      expect(await access(second, session)).toBe(200);

    const answer = await call(
      first,
      'DELETE',
      `/auth/sessions/${closed.id}`,
      kept,
    );
    expect(answer).toMatchObject({ statusCode: 204, setCookie: undefined });

    const denied = await call(second, 'GET', '/accounts', closed);
    expect(denied.statusCode).toBe(401);
    expect(JSON.parse(denied.body)).toMatchObject({
      error: { code: 'UNAUTHENTICATED' },
    });
    expect(await access(first, closed)).toBe(401);
    expect(await access(first, kept)).toBe(200);
    expect(await access(second, kept)).toBe(200);
    expect(await closures()).toEqual([
      { action: 'session_revoked', session_id: closed.id },
    ]);
  });

  it('closing the current session expires its cookie and denies it elsewhere', async () => {
    const current = await login(first);
    const other = await login(first);
    const answer = await call(
      first,
      'DELETE',
      `/auth/sessions/${current.id}`,
      current,
    );
    expect(answer.statusCode).toBe(204);
    expect(answer.setCookie).toMatch(/^__Host-seshat_session=;.*; Max-Age=0$/u);
    expect(await access(second, current)).toBe(401);
    expect(await access(second, other)).toBe(200);
  });

  it('Gherkin 2: closing all revokes every session of the user on the server', async () => {
    const current = await login(first);
    const others = [await login(first), await login(second)];
    const foreign = await login(second, randomUUID());

    const answer = await call(first, 'DELETE', '/auth/sessions/all', current);
    expect(answer.statusCode).toBe(204);
    expect(answer.setCookie).toContain('Max-Age=0');

    for (const session of [current, ...others]) {
      expect(await access(first, session)).toBe(401);
      expect(await access(second, session)).toBe(401);
      expect((await stored(session)).revoked_at).toEqual(start);
    }
    expect(await access(first, foreign)).toBe(200);
    expect(await closures()).toEqual([
      { action: 'all_sessions_revoked', session_id: null },
    ]);
    expect(await closures(foreign.userId)).toEqual([]);
  });

  it('Gherkin 3: refuses a protected resource at exactly 30 minutes without activity', async () => {
    const used = await login(first);
    const idle = await login(first);

    setClocks(SESSION_INACTIVITY_LIMIT_MS - 1);
    expect(await access(second, used)).toBe(200);

    setClocks(SESSION_INACTIVITY_LIMIT_MS);
    expect(await access(second, idle)).toBe(401);
    expect(
      (await call(first, 'GET', '/auth/sessions/active', idle)).statusCode,
    ).toBe(401);
    expect(
      (await call(first, 'DELETE', '/auth/sessions/all', idle)).statusCode,
    ).toBe(401);

    // The refused session changed nothing; the one in use stays active.
    expect((await stored(idle)).last_seen_at).toEqual(start);
    expect(await access(first, used)).toBe(200);
    expect(await closures()).toEqual([]);
  });

  it('ends a session in constant use at exactly 12 hours after the login', async () => {
    const session = await login(first);
    const step = 29 * MINUTE;
    let instance = second;
    for (
      let offset = step;
      offset < SESSION_ABSOLUTE_LIMIT_MS;
      offset += step
    ) {
      setClocks(offset);
      expect(await access(instance, session)).toBe(200);
      instance = instance === first ? second : first;
    }
    setClocks(SESSION_ABSOLUTE_LIMIT_MS - 1);
    expect(await access(first, session)).toBe(200);
    setClocks(SESSION_ABSOLUTE_LIMIT_MS);
    expect(await access(first, session)).toBe(401);
    expect(await access(second, session)).toBe(401);
  });

  it('accepts a session from an instance up to 5 seconds ahead, and no more', async () => {
    first.clock.setTo(SESSION_CLOCK_SKEW_TOLERANCE_MS);
    const accepted = await login(first);
    expect(await access(second, accepted)).toBe(200);
    // The slower instance did not move the last activity backwards.
    expect((await stored(accepted)).last_seen_at).toEqual(
      at(SESSION_CLOCK_SKEW_TOLERANCE_MS),
    );

    first.clock.setTo(SESSION_CLOCK_SKEW_TOLERANCE_MS + 1);
    const refused = await login(first);
    expect(await access(second, refused)).toBe(401);
    expect(await access(first, refused)).toBe(200);
  });

  it('closes a session that only a slower instance would still accept', async () => {
    const expired = await login(second);
    setClocks(MINUTE);
    const current = await login(first);
    first.clock.setTo(SESSION_INACTIVITY_LIMIT_MS);
    second.clock.setTo(SESSION_INACTIVITY_LIMIT_MS - 4_000);
    expect(await access(first, expired)).toBe(401);

    const answer = await call(
      first,
      'DELETE',
      `/auth/sessions/${expired.id}`,
      current,
    );
    expect(answer.statusCode).toBe(204);
    expect(await access(second, expired)).toBe(401);
    expect((await stored(expired)).last_seen_at).toEqual(start);
    // It had already ended, so nothing happened that deserves an event.
    expect(await closures()).toEqual([]);
  });

  it('INV-036: answers 404 to a foreign session id and leaves that session active', async () => {
    const current = await login(first);
    const foreign = await login(first, randomUUID());
    const correlationId = randomUUID();
    const answers: Answer[] = [];
    for (const id of [foreign.id, randomUUID()])
      answers.push(
        await call(
          second,
          'DELETE',
          `/auth/sessions/${id}`,
          current,
          correlationId,
        ),
      );
    expect(answers[0]?.statusCode).toBe(404);
    expect(answers[1]).toEqual(answers[0]);

    const list = await call(second, 'GET', '/auth/sessions/active', current);
    expect(list.body).toContain(current.id);
    expect(list.body).not.toContain(foreign.id);
    expect((await stored(foreign)).revoked_at).toBeNull();
    expect(await access(first, foreign)).toBe(200);
    expect(await access(second, foreign)).toBe(200);
    expect(await closures()).toEqual([]);
    expect(await closures(foreign.userId)).toEqual([]);
  });

  it('denies a request that reached the session while another instance was closing it', async () => {
    const current = await login(first);
    const closed = await login(second);
    setClocks(1_000);
    const gate = new Client({ connectionString: database.connectionString });
    await gate.connect();
    try {
      // The event cannot be written yet, so the revocation stays uncommitted.
      await gate.query('BEGIN');
      await gate.query('LOCK TABLE security_events IN SHARE MODE');
      const closing = call(
        first,
        'DELETE',
        `/auth/sessions/${closed.id}`,
        current,
      );
      await waitForBlockedStatements(1);
      const use = access(second, closed);
      await waitForBlockedStatements(2);
      await gate.query('COMMIT');
      expect((await closing).statusCode).toBe(204);
      expect(await use).toBe(401);
    } finally {
      await gate.end();
    }
    expect(await stored(closed)).toEqual({
      last_seen_at: start,
      revoked_at: at(1_000),
    });
  });

  it('keeps a session closed whatever the order of simultaneous uses', async () => {
    const current = await login(first);
    for (let round = 0; round < 10; round += 1) {
      const closed = await login(second);
      const [answer, ...uses] = await Promise.all([
        call(first, 'DELETE', `/auth/sessions/${closed.id}`, current),
        access(second, closed),
        access(second, closed),
      ]);
      expect(answer.statusCode).toBe(204);
      for (const status of uses) expect([200, 401]).toContain(status);
      expect(await access(second, closed)).toBe(401);
      expect((await stored(closed)).revoked_at).not.toBeNull();
    }
    expect(await closures()).toHaveLength(10);
  });

  it('refuses the closing whose own session was closed meanwhile', async () => {
    for (let round = 0; round < 10; round += 1) {
      userId = randomUUID();
      const left = await login(first);
      const right = await login(second);
      // Each one closes the other at the same time: only one may succeed.
      const [byLeft, byRight] = await Promise.all([
        call(first, 'DELETE', `/auth/sessions/${right.id}`, left),
        call(second, 'DELETE', `/auth/sessions/${left.id}`, right),
      ]);
      expect([byLeft.statusCode, byRight.statusCode].sort()).toEqual([
        204, 401,
      ]);
      const [winner, loser] =
        byLeft.statusCode === 204 ? [left, right] : [right, left];
      expect(await access(second, winner)).toBe(200);
      expect(await access(first, loser)).toBe(401);
      expect(await closures()).toEqual([
        { action: 'session_revoked', session_id: loser.id },
      ]);
    }
  });

  it('INV-041: records each access change once, with its instant and correlation', async () => {
    const correlations = Array.from({ length: 4 }, () => randomUUID());
    const current = await login(first);
    const one = await login(second);
    const other = await login(second);
    const requests = [
      [`/auth/sessions/${one.id}`, current],
      ['/auth/sessions/others', current],
      ['/auth/sessions', current],
    ] as const;
    for (const [index, [url, session]] of requests.entries()) {
      setClocks((index + 1) * 1_000);
      expect(
        (await call(first, 'DELETE', url, session, correlations[index]))
          .statusCode,
      ).toBe(204);
    }
    setClocks(4_000);
    const last = await login(first);
    setClocks(5_000);
    expect(
      (
        await call(
          second,
          'DELETE',
          '/auth/sessions/all',
          last,
          correlations[3],
        )
      ).statusCode,
    ).toBe(204);
    // Refused or repeated requests change nothing and add no event.
    setClocks(6_000);
    for (const session of [current, other, last])
      expect(
        (await call(first, 'DELETE', '/auth/sessions/all', session)).statusCode,
      ).toBe(401);
    expect(
      (await call(first, 'DELETE', '/auth/sessions', last)).statusCode,
    ).toBe(204);

    const recorded = await events();
    const logins = recorded.filter((event) => event.action === 'login');
    expect(logins.map((event) => event.session_id).sort()).toEqual(
      [current.id, one.id, other.id, last.id].sort(),
    );
    expect(recorded.every((event) => event.result === 'succeeded')).toBe(true);
    expect(recorded.filter((event) => event.action !== 'login')).toEqual([
      {
        action: 'session_revoked',
        session_id: one.id,
        result: 'succeeded',
        occurred_at: at(1_000),
        correlation_id: correlations[0],
      },
      {
        action: 'other_sessions_revoked',
        session_id: null,
        result: 'succeeded',
        occurred_at: at(2_000),
        correlation_id: correlations[1],
      },
      {
        action: 'logout',
        session_id: current.id,
        result: 'succeeded',
        occurred_at: at(3_000),
        correlation_id: correlations[2],
      },
      {
        action: 'all_sessions_revoked',
        session_id: null,
        result: 'succeeded',
        occurred_at: at(5_000),
        correlation_id: correlations[3],
      },
    ]);
    await expect(
      sql.query(
        'UPDATE security_events SET occurred_at = now() WHERE user_id = $1',
        [userId],
      ),
    ).rejects.toMatchObject({ code: '55000' });
  });

  it('answers 503 and closes nothing when the event cannot be stored', async () => {
    const current = await login(first);
    const other = await login(first);
    await sql.query('ALTER TABLE security_events RENAME TO events_offline');
    try {
      for (const path of [`/${other.id}`, `/${current.id}`, '/others', '/all'])
        expect(
          await call(first, 'DELETE', `/auth/sessions${path}`, current),
        ).toMatchObject({ statusCode: 503, setCookie: undefined });
    } finally {
      await sql.query('ALTER TABLE events_offline RENAME TO security_events');
    }
    expect(await access(second, current)).toBe(200);
    expect(await access(second, other)).toBe(200);
    expect(await closures()).toEqual([]);
  });

  it('INV-042: keeps secrets, the User-Agent and the address out of lists, events and logs', async () => {
    const correlationId = randomUUID();
    const other = await login(second);
    const current = await login(first);
    const list = await call(
      first,
      'GET',
      '/auth/sessions/active',
      current,
      correlationId,
    );
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.body)).toEqual({
      items: [current, other].map((session) => ({
        id: session.id,
        device: { browser: 'firefox', operatingSystem: 'linux' },
        createdAt: start.toISOString(),
        lastSeenAt: start.toISOString(),
        current: session === current,
      })),
    });
    await call(first, 'DELETE', '/auth/sessions/all', current);
    await call(first, 'GET', '/accounts', current);

    const rows = await sql.query<{ row: string }>(
      'SELECT to_jsonb(e)::text AS row FROM security_events e',
    );
    const recorded = JSON.stringify(rows.rows);
    // Every request of this file went through both captured loggers.
    const logs = JSON.stringify(logEntries);
    expect(logs).toContain(correlationId);
    expect(recorded).toContain(current.id);
    for (const output of [list.body, recorded, logs]) {
      for (const token of issuedTokens) {
        expect(output).not.toContain(token);
        expect(output).not.toContain(hash(token));
      }
      for (const detail of [
        'Mozilla',
        'Gecko',
        '127.0.0.1',
        '@example.test',
        password,
      ])
        expect(output).not.toContain(detail);
    }
  });
});

import 'reflect-metadata';

import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  OpaqueSessionService,
  identifySessionDevice,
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
import { configureApplication } from '../src/platform/configure-application.js';
import { PrivacySafeLogger } from '../src/platform/privacy-safe-logger.js';

const ownerId = 'b36bfe2a-f319-49a8-aade-2a536ea3af38';
const otherOwnerId = 'c36bfe2a-f319-49a8-aade-2a536ea3af38';

describe('US-016 actor resolution and ownership across HTTP and PostgreSQL', () => {
  let application: NestFastifyApplication;
  let database: PostgresTestDatabase;
  let sql: Client;
  let sessions: OpaqueSessionService;
  let ownedAccountId: string;
  let otherAccountId: string;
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
      const source = await readFile(
        new URL(
          `../../../packages/database/prisma/migrations/${migration}/migration.sql`,
          import.meta.url,
        ),
        'utf8',
      );
      await sql.query(source);
    }

    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    application = module.createNestApplication<NestFastifyApplication>(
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
    sessions = application.get(OpaqueSessionService);

    ownedAccountId = await createAccount(ownerId, 'Owned account');
    otherAccountId = await createAccount(otherOwnerId, 'Other account');
  }, 60_000);

  afterAll(async (): Promise<void> => {
    await application.close();
    await sql.end();
    await database.stop();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  async function createAccount(actorId: string, name: string): Promise<string> {
    const session = await issueSession(actorId);
    const response = await application.inject({
      headers: { cookie: cookie(session.token) },
      method: 'POST',
      payload: {
        color: null,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: null,
        icon: null,
        initialBalance: '100.00',
        institution: null,
        name,
        typeKey: 'checking-account',
      },
      url: '/api/v1/accounts',
    });
    expect(response.statusCode).toBe(201);
    const body: unknown = response.json();
    if (
      typeof body !== 'object' ||
      body === null ||
      !('id' in body) ||
      typeof body.id !== 'string'
    ) {
      throw new Error('Created account response is missing its id.');
    }
    return body.id;
  }

  function cookie(token: string): string {
    return `__Host-seshat_session=${token}`;
  }

  async function issueSession(actorId: string): Promise<{ token: string }> {
    const session = await sessions.issue(actorId);
    issuedTokens.push(session.token);
    return session;
  }

  it('resolves the cookie actor and returns only that actor’s account', async (): Promise<void> => {
    const session = await issueSession(ownerId);
    const headers = { cookie: cookie(session.token) };
    const own = await application.inject({
      headers,
      method: 'GET',
      url: `/api/v1/accounts/${ownedAccountId}`,
    });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({
      id: ownedAccountId,
      name: 'Owned account',
    });

    const list = await application.inject({
      headers,
      method: 'GET',
      url: '/api/v1/accounts',
    });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      expect.objectContaining({ id: ownedAccountId }),
    ]);
    const persisted = await sql.query<{ owner_id: string }>(
      'SELECT owner_id FROM accounts WHERE id = $1',
      [ownedAccountId],
    );
    expect(persisted.rows).toEqual([{ owner_id: ownerId }]);
    const audit = await sql.query<{ actor_id: string; owner_id: string }>(
      'SELECT actor_id, owner_id FROM financial_audit_events WHERE resource_id = $1',
      [ownedAccountId],
    );
    expect(audit.rows).toEqual([{ actor_id: ownerId, owner_id: ownerId }]);
  });

  it.each(['missing', 'expired', 'revoked'] as const)(
    'rejects a %s session before reading protected data',
    async (state): Promise<void> => {
      const session = await issueSession(ownerId);
      if (state === 'expired') {
        const tokenHash = createHash('sha256')
          .update(session.token)
          .digest('hex');
        await sql.query(
          "UPDATE user_sessions SET last_seen_at = NOW() - INTERVAL '31 minutes' WHERE token_hash = $1",
          [tokenHash],
        );
      } else if (state === 'revoked') {
        await sessions.revoke(session.token);
      }
      const response = await application.inject({
        ...(state === 'missing'
          ? {}
          : { headers: { cookie: cookie(session.token) } }),
        method: 'GET',
        url: `/api/v1/accounts/${ownedAccountId}`,
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        error: { code: 'UNAUTHENTICATED' },
      });
      expect(response.body).not.toContain('Owned account');
      expect(JSON.stringify(logEntries)).not.toContain(session.token);
    },
  );

  it('denies cross-owner reads and writes without changing the account or audit history', async (): Promise<void> => {
    const session = await issueSession(ownerId);
    const headers = { cookie: cookie(session.token) };
    const before = await sql.query<{ name: string; version: number }>(
      'SELECT name, version FROM accounts WHERE id = $1',
      [otherAccountId],
    );
    const auditBefore = await sql.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM financial_audit_events WHERE resource_id = $1',
      [otherAccountId],
    );

    const read = await application.inject({
      headers,
      method: 'GET',
      url: `/api/v1/accounts/${otherAccountId}`,
    });
    expect(read.statusCode).toBe(404);
    expect(read.body).not.toContain('Other account');
    const write = await application.inject({
      headers,
      method: 'PATCH',
      payload: {
        color: null,
        description: null,
        icon: null,
        institution: null,
        name: 'Unauthorized change',
        typeKey: 'checking-account',
      },
      url: `/api/v1/accounts/${otherAccountId}`,
    });
    expect(write.statusCode).toBe(404);
    expect(write.body).not.toContain('Other account');
    const after = await sql.query<{ name: string; version: number }>(
      'SELECT name, version FROM accounts WHERE id = $1',
      [otherAccountId],
    );
    const auditAfter = await sql.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM financial_audit_events WHERE resource_id = $1',
      [otherAccountId],
    );
    expect(after.rows).toEqual(before.rows);
    expect(auditAfter.rows).toEqual(auditBefore.rows);
  });

  describe('US-091 session management', () => {
    const userAgent =
      'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';
    const correlationId = '7d5d0f0c-52b5-4a83-9a5c-0d8f3e1f6a10';
    let userId: string;

    beforeEach((): void => {
      userId = randomUUID();
    });

    async function login(): Promise<{ id: string; cookie: string }> {
      const session = await sessions.issue(
        userId,
        identifySessionDevice(userAgent),
      );
      issuedTokens.push(session.token);
      const stored = await sql.query<{ id: string }>(
        'SELECT id FROM user_sessions WHERE token_hash = $1',
        [createHash('sha256').update(session.token).digest('hex')],
      );
      const id = stored.rows[0]?.id;
      if (id === undefined) throw new Error('Session was not stored.');
      return { id, cookie: cookie(session.token) };
    }

    async function call(
      method: 'GET' | 'DELETE',
      path: string,
      sessionCookie: string,
      app = application,
    ): Promise<{
      statusCode: number;
      body: string;
      setCookie: string | undefined;
    }> {
      const response = await app.inject({
        method,
        url: `/api/v1/auth/sessions${path}`,
        headers: {
          cookie: sessionCookie,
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

    async function events(): Promise<
      readonly { action: string; session_id: string | null }[]
    > {
      const result = await sql.query<{
        action: string;
        session_id: string | null;
      }>(
        "SELECT action, session_id FROM security_events WHERE user_id = $1 AND action <> 'login' ORDER BY occurred_at",
        [userId],
      );
      return result.rows;
    }

    it('lists only the sessions of the actor, without secrets', async () => {
      const other = await login();
      const current = await login();
      await issueSession(ownerId);
      const response = await call('GET', '/active', current.cookie);
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as {
        items: Record<string, unknown>[];
      };
      expect(body.items.map((item) => [item.id, item.current])).toEqual([
        [current.id, true],
        [other.id, false],
      ]);
      expect(body.items[0]?.device).toEqual({
        browser: 'firefox',
        operatingSystem: 'linux',
      });
      expect(Object.keys(body.items[0] ?? {}).sort()).toEqual([
        'createdAt',
        'current',
        'device',
        'id',
        'lastSeenAt',
      ]);
    });

    it('denies the closed session on its next request at another instance', async () => {
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      const secondInstance =
        module.createNestApplication<NestFastifyApplication>(
          new FastifyAdapter(),
          { logger: false },
        );
      configureApplication(secondInstance);
      await secondInstance.init();
      await secondInstance.getHttpAdapter().getInstance().ready();
      try {
        const kept = await login();
        const closed = await login();
        expect(
          (await call('GET', '', closed.cookie, secondInstance)).statusCode,
        ).toBe(204);
        const response = await call('DELETE', `/${closed.id}`, kept.cookie);
        expect(response).toMatchObject({
          statusCode: 204,
          setCookie: undefined,
        });
        expect(
          (await call('GET', '', closed.cookie, secondInstance)).statusCode,
        ).toBe(401);
        expect(
          (await call('GET', '', kept.cookie, secondInstance)).statusCode,
        ).toBe(204);
        expect(
          (await call('DELETE', `/${closed.id}`, kept.cookie)).statusCode,
        ).toBe(204);
        expect(await events()).toEqual([
          { action: 'session_revoked', session_id: closed.id },
        ]);
      } finally {
        await secondInstance.close();
      }
    });

    it('does not distinguish a foreign session from an unknown one', async () => {
      const current = await login();
      const foreign = await issueSession(otherOwnerId);
      const row = await sql.query<{ id: string }>(
        'SELECT id FROM user_sessions WHERE token_hash = $1',
        [createHash('sha256').update(foreign.token).digest('hex')],
      );
      const answers = [];
      for (const id of [row.rows[0]?.id ?? '', randomUUID()]) {
        const { statusCode, body } = await call(
          'DELETE',
          `/${id}`,
          current.cookie,
        );
        answers.push({ statusCode, body });
      }
      expect(answers[0]?.statusCode).toBe(404);
      expect(answers[1]).toEqual(answers[0]);
      expect((await call('GET', '', cookie(foreign.token))).statusCode).toBe(
        204,
      );
      expect(await events()).toEqual([]);
    });

    it('closes every session, including the current one', async () => {
      const remote = await login();
      const current = await login();
      const response = await call('DELETE', '/all', current.cookie);
      expect(response.statusCode).toBe(204);
      expect(response.setCookie).toContain('Max-Age=0');
      for (const session of [remote, current])
        expect((await call('GET', '/active', session.cookie)).statusCode).toBe(
          401,
        );
      expect(await events()).toEqual([
        { action: 'all_sessions_revoked', session_id: null },
      ]);
    });

    it('refuses the management routes after 30 minutes without activity', async () => {
      const idle = await login();
      const other = await login();
      await sql.query(
        "UPDATE user_sessions SET last_seen_at = NOW() - INTERVAL '30 minutes' WHERE id = $1",
        [idle.id],
      );
      expect((await call('GET', '/active', idle.cookie)).statusCode).toBe(401);
      expect(
        (await call('DELETE', `/${other.id}`, idle.cookie)).statusCode,
      ).toBe(401);
      expect((await call('DELETE', '/all', idle.cookie)).statusCode).toBe(401);
      expect((await call('GET', '', other.cookie)).statusCode).toBe(204);
    });

    it('records the correlation id and never the raw User-Agent', async () => {
      const current = await login();
      expect(
        await call('DELETE', `/${current.id}`, current.cookie),
      ).toMatchObject({
        statusCode: 204,
        setCookie: expect.stringContaining('Max-Age=0') as string,
      });
      const dump = await sql.query<{ row: string }>(
        `SELECT to_jsonb(s)::text AS row FROM user_sessions s WHERE user_id = $1
         UNION ALL
         SELECT to_jsonb(e)::text FROM security_events e WHERE user_id = $1`,
        [userId],
      );
      const stored = JSON.stringify(dump.rows);
      expect(stored).toContain(correlationId);
      expect(stored).not.toContain('Mozilla');
      expect(stored).not.toContain('127.0.0.1');
      expect(JSON.stringify(logEntries)).not.toContain('Mozilla');
    });
  });

  it('keeps session tokens and financial details out of logs', (): void => {
    const logs = JSON.stringify(logEntries);
    for (const token of issuedTokens) expect(logs).not.toContain(token);
    for (const detail of [
      '100.00',
      'Owned account',
      'Other account',
      'Unauthorized change',
    ]) {
      expect(logs).not.toContain(detail);
    }
  });
});

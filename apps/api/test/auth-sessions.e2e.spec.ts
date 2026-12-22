import {
  AuthenticateUserUseCase,
  InvalidOpaqueSessionError,
  ListOwnedAccountsUseCase,
  OpaqueSessionService,
} from '@seshat/application';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

describe('API browser sessions', () => {
  let application: NestFastifyApplication | undefined;

  afterEach(async (): Promise<void> => {
    await application?.close();
    application = undefined;
    vi.clearAllMocks();
  });

  it('creates, checks, and revokes an opaque cookie without returning provider credentials', async () => {
    const authenticate = vi
      .fn<AuthenticateUserUseCase['execute']>()
      .mockResolvedValue({ userId: '00000000-0000-4000-8000-000000000001' });
    const issue = vi
      .fn()
      .mockResolvedValue({ token: 'a'.repeat(43), expiresAt: new Date() });
    let revoked = false;
    const resolve = vi
      .fn()
      .mockImplementation(() =>
        revoked
          ? Promise.reject(new Error('revoked'))
          : Promise.resolve('00000000-0000-4000-8000-000000000001'),
      );
    const revoke = vi.fn().mockImplementation(() => {
      revoked = true;
      return Promise.resolve();
    });
    const revokeOtherSessions = vi.fn().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthenticateUserUseCase)
      .useValue({
        executeWith: async (
          credentials: Readonly<{ email: string; password: string }>,
          onAuthenticated: (
            identity: Readonly<{ userId: string }>,
          ) => Promise<unknown>,
        ) => onAuthenticated(await authenticate(credentials)),
      })
      .overrideProvider(OpaqueSessionService)
      .useValue({ issue, resolve, revoke, revokeOtherSessions })
      .overrideProvider(ListOwnedAccountsUseCase)
      .useValue({ execute: vi.fn().mockResolvedValue([]) })
      .compile();
    application = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();

    const login = await application.inject({
      method: 'POST',
      url: '/api/v1/auth/sessions',
      payload: {
        email: 'synthetic@example.test',
        password: 'synthetic-password',
      },
    });
    expect(login.statusCode).toBe(204);
    expect(login.body).toBe('');
    expect(login.headers['set-cookie']).toContain(
      'HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200',
    );
    expect(login.headers['set-cookie']).toContain('__Host-seshat_session=');
    expect(login.body).not.toContain('synthetic');
    const browserCookie = `__Host-seshat_session=${'a'.repeat(43)}`;

    const check = await application.inject({
      method: 'GET',
      url: '/api/v1/auth/sessions',
      headers: { cookie: browserCookie },
    });
    expect(check.statusCode).toBe(204);
    expect(resolve).toHaveBeenCalledWith('a'.repeat(43));

    const protectedRead = await application.inject({
      method: 'GET',
      url: '/api/v1/accounts',
      headers: { cookie: browserCookie },
    });
    expect(protectedRead.statusCode).toBe(200);
    const protectedWrite = await application.inject({
      method: 'POST',
      url: '/api/v1/accounts',
      headers: { cookie: browserCookie },
      payload: {},
    });
    expect(protectedWrite.statusCode).toBe(400);

    const remoteClose = await application.inject({
      method: 'DELETE',
      url: '/api/v1/auth/sessions/others',
      headers: { cookie: browserCookie },
    });
    expect(remoteClose.statusCode).toBe(204);
    expect(revokeOtherSessions).toHaveBeenCalledWith('a'.repeat(43));
    const unauthenticatedRemoteClose = await application.inject({
      method: 'DELETE',
      url: '/api/v1/auth/sessions/others',
    });
    expect(unauthenticatedRemoteClose.statusCode).toBe(401);

    const logout = await application.inject({
      method: 'DELETE',
      url: '/api/v1/auth/sessions',
      headers: { cookie: browserCookie },
    });
    expect(logout.statusCode).toBe(204);
    expect(revoke).toHaveBeenCalledWith('a'.repeat(43));
    expect(logout.headers['set-cookie']).toContain('Max-Age=0');

    const afterLogout = await application.inject({
      method: 'GET',
      url: '/api/v1/auth/sessions',
      headers: { cookie: browserCookie },
    });
    expect(afterLogout.statusCode).toBe(401);
    for (const method of ['GET', 'POST'] as const) {
      const denied = await application.inject({
        method,
        url: '/api/v1/accounts',
        headers: { cookie: browserCookie },
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(denied.statusCode).toBe(401);
    }
  });

  describe('session management routes', () => {
    const cookie = `__Host-seshat_session=${'a'.repeat(43)}`;
    const sessionId = '11111111-1111-4111-8111-11111111111a';
    const listActive = vi.fn<OpaqueSessionService['listActive']>();
    const revokeAllSessions =
      vi.fn<OpaqueSessionService['revokeAllSessions']>();
    const revokeOtherSessions =
      vi.fn<OpaqueSessionService['revokeOtherSessions']>();
    const revokeOwnedSession =
      vi.fn<OpaqueSessionService['revokeOwnedSession']>();

    async function start(): Promise<NestFastifyApplication> {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(OpaqueSessionService)
        .useValue({
          listActive,
          revokeAllSessions,
          revokeOtherSessions,
          revokeOwnedSession,
        })
        .compile();
      application = module.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
      );
      configureApplication(application);
      await application.init();
      await application.getHttpAdapter().getInstance().ready();
      return application;
    }

    const routes = [
      ['GET', '/api/v1/auth/sessions/active'],
      ['DELETE', '/api/v1/auth/sessions/all'],
      ['DELETE', '/api/v1/auth/sessions/others'],
      ['DELETE', `/api/v1/auth/sessions/${sessionId}`],
    ] as const;

    it('lists active sessions with the documented fields only', async () => {
      const instant = new Date('2026-12-22T12:00:00.000Z');
      listActive.mockResolvedValue([
        {
          id: sessionId,
          device: { browser: 'edge', operatingSystem: null },
          createdAt: instant,
          lastSeenAt: instant,
          current: true,
        },
      ]);
      const response = await (
        await start()
      ).inject({
        method: 'GET',
        url: '/api/v1/auth/sessions/active',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json()).toEqual({
        items: [
          {
            id: sessionId,
            device: { browser: 'edge', operatingSystem: null },
            createdAt: instant.toISOString(),
            lastSeenAt: instant.toISOString(),
            current: true,
          },
        ],
      });
    });

    it('closes all sessions and expires the cookie', async () => {
      revokeAllSessions.mockResolvedValue(undefined);
      const response = await (
        await start()
      ).inject({
        method: 'DELETE',
        url: '/api/v1/auth/sessions/all',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(204);
      expect(response.headers['set-cookie']).toContain('Max-Age=0');
      expect(revokeOwnedSession).not.toHaveBeenCalled();
    });

    it('expires the cookie only when the closed session is the current one', async () => {
      const app = await start();
      for (const current of [true, false]) {
        revokeOwnedSession.mockResolvedValue({ current });
        const response = await app.inject({
          method: 'DELETE',
          url: `/api/v1/auth/sessions/${sessionId.toUpperCase()}`,
          headers: { cookie },
        });
        expect(response.statusCode).toBe(204);
        expect(response.headers['set-cookie'] !== undefined).toBe(current);
      }
      expect(revokeOwnedSession).toHaveBeenCalledWith(
        'a'.repeat(43),
        sessionId,
      );
    });

    it('rejects an id that is not a UUID', async () => {
      const response = await (
        await start()
      ).inject({
        method: 'DELETE',
        url: '/api/v1/auth/sessions/not-a-uuid',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(400);
    });

    it('separates a missing session, an ended session and a storage failure', async () => {
      const app = await start();
      const fail = (error: Error): void => {
        for (const operation of [
          listActive,
          revokeAllSessions,
          revokeOtherSessions,
          revokeOwnedSession,
        ])
          operation.mockRejectedValue(error);
      };
      for (const [method, url] of routes) {
        expect((await app.inject({ method, url })).statusCode).toBe(401);
        fail(new InvalidOpaqueSessionError());
        const ended = await app.inject({ method, url, headers: { cookie } });
        expect(ended.statusCode).toBe(401);
        fail(new Error('private database detail'));
        const failed = await app.inject({ method, url, headers: { cookie } });
        expect(failed.statusCode).toBe(503);
        expect(failed.json()).toMatchObject({
          error: { code: 'SERVICE_UNAVAILABLE' },
        });
        expect(failed.body).not.toContain('private');
        expect(failed.headers['set-cookie']).toBeUndefined();
      }
    });
  });

  it.each(['30 minute inactivity', '12 hour absolute lifetime'])(
    'rejects protected reads and writes after %s expiry',
    async (): Promise<void> => {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(OpaqueSessionService)
        .useValue({
          resolve: vi.fn().mockRejectedValue(new Error('Session expired.')),
        })
        .compile();
      application = module.createNestApplication<NestFastifyApplication>(
        new FastifyAdapter(),
      );
      configureApplication(application);
      await application.init();
      await application.getHttpAdapter().getInstance().ready();
      const cookie = `__Host-seshat_session=${'a'.repeat(43)}`;
      for (const method of ['GET', 'POST'] as const) {
        const response = await application.inject({
          method,
          url: '/api/v1/accounts',
          headers: { cookie },
          ...(method === 'POST' ? { payload: {} } : {}),
        });
        expect(response.statusCode).toBe(401);
      }
    },
  );
});

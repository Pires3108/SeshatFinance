import {
  AuthenticateUserUseCase,
  InvalidOpaqueSessionError,
  OwnedSessionNotFoundError,
  type OpaqueSessionService,
  type IdentityAuthenticationGateway,
} from '@seshat/application';
import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { SessionController, readSessionCookie } from './session.controller.js';
import { IdentityAuthenticationError } from './supabase-identity-authentication.gateway.js';

describe('SessionController', () => {
  it('uses the socket address and ignores a spoofed forwarding header', async () => {
    const reserve = vi.fn().mockResolvedValue(null);
    const authenticate = new AuthenticateUserUseCase(
      { authenticate: vi.fn() },
      { runExclusive: vi.fn() },
      { now: () => new Date('2026-10-13T12:00:00Z') },
      { reserve, finish: vi.fn() },
    );
    const controller = new SessionController(authenticate, {
      issue: vi.fn(),
    } as unknown as OpaqueSessionService);
    await expect(
      controller.login(
        { email: 'synthetic@example.test', password: 'wrong' },
        {
          ip: '192.0.2.1',
          headers: { 'x-forwarded-for': '198.51.100.1' },
        } as unknown as FastifyRequest,
        { header: vi.fn() } as unknown as FastifyReply,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(reserve).toHaveBeenCalledWith('192.0.2.1', expect.any(Date));
  });

  it('fails closed when the socket address is unavailable', async () => {
    const authenticate = authentication({ authenticate: vi.fn() });
    const controller = new SessionController(authenticate, {
      issue: vi.fn(),
    } as unknown as OpaqueSessionService);
    await expect(
      controller.login(
        { email: 'synthetic@example.test', password: 'wrong' },
        {
          ip: '',
          headers: { 'x-forwarded-for': '198.51.100.1' },
        } as unknown as FastifyRequest,
        { header: vi.fn() } as unknown as FastifyReply,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
  const authentication = (
    gateway: IdentityAuthenticationGateway,
  ): AuthenticateUserUseCase =>
    new AuthenticateUserUseCase(
      gateway,
      {
        runExclusive: async (_email, action) =>
          action({
            isLocked: vi.fn().mockResolvedValue(false),
            recordFailure: vi.fn().mockResolvedValue(undefined),
            clear: vi.fn().mockResolvedValue(undefined),
          }),
      },
      { now: () => new Date('2026-10-09T12:00:00Z') },
    );

  it('issues only a secure HttpOnly cookie after valid credentials', async () => {
    const authenticate = authentication({
      authenticate: vi.fn().mockResolvedValue({ userId: 'user-id' }),
    });
    const issue = vi
      .fn()
      .mockResolvedValue({ token: 'a'.repeat(43), expiresAt: new Date() });
    const sessions = { issue } as unknown as OpaqueSessionService;
    const header = vi.fn();
    const controller = new SessionController(authenticate, sessions);

    await controller.login(
      { email: 'synthetic@example.test', password: 'synthetic-password' },
      {
        ip: '192.0.2.1',
        headers: {
          'user-agent':
            'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
          'x-forwarded-for': '198.51.100.8',
        },
      } as unknown as FastifyRequest,
      { header } as unknown as FastifyReply,
    );

    expect(issue).toHaveBeenCalledWith('user-id', {
      browser: 'firefox',
      operatingSystem: 'linux',
    });
    expect(header).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining(
        'HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200',
      ),
    );
  });

  it('does not issue a session for invalid credentials', async () => {
    const authenticate = authentication({
      authenticate: vi
        .fn()
        .mockRejectedValue(new IdentityAuthenticationError()),
    });
    const issue = vi.fn();
    const sessions = { issue } as unknown as OpaqueSessionService;
    const controller = new SessionController(authenticate, sessions);

    await expect(
      controller.login(
        { email: 'synthetic@example.test', password: 'wrong' },
        { ip: '192.0.2.1', headers: {} } as FastifyRequest,
        {
          header: vi.fn(),
        } as unknown as FastifyReply,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(issue).not.toHaveBeenCalled();
  });

  it('maps failures of the session management routes', async () => {
    const failing = (error: Error): SessionController => {
      const reject = vi.fn().mockRejectedValue(error);
      return new SessionController(authentication({ authenticate: vi.fn() }), {
        listActive: reject,
        revokeAllSessions: reject,
        revokeOtherSessions: reject,
        revokeOwnedSession: reject,
      } as unknown as OpaqueSessionService);
    };
    const request = {
      headers: { cookie: `__Host-seshat_session=${'a'.repeat(43)}` },
    } as FastifyRequest;
    const header = vi.fn();
    const reply = { header } as unknown as FastifyReply;
    for (const [error, expected] of [
      [new InvalidOpaqueSessionError(), UnauthorizedException],
      [new OwnedSessionNotFoundError(), NotFoundException],
      [new Error('private database detail'), ServiceUnavailableException],
    ] as const) {
      const controller = failing(error);
      await expect(
        controller.listActiveSessions(request),
      ).rejects.toBeInstanceOf(expected);
      await expect(
        controller.closeOtherSessions(request),
      ).rejects.toBeInstanceOf(expected);
      await expect(
        controller.closeAllSessions(request, reply),
      ).rejects.toBeInstanceOf(expected);
      await expect(
        controller.closeSession('session-id', request, reply),
      ).rejects.toBeInstanceOf(expected);
    }
    expect(header).not.toHaveBeenCalled();
  });

  it('reports session storage failure without calling it invalid credentials', async () => {
    const authenticate = authentication({
      authenticate: vi.fn().mockResolvedValue({ userId: 'user-id' }),
    });
    const sessions = {
      issue: vi.fn().mockRejectedValue(new Error('private database detail')),
    } as unknown as OpaqueSessionService;
    const controller = new SessionController(authenticate, sessions);
    await expect(
      controller.login(
        { email: 'synthetic@example.test', password: 'synthetic-password' },
        { ip: '192.0.2.1', headers: {} } as FastifyRequest,
        { header: vi.fn() } as unknown as FastifyReply,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('revokes the session and clears the cookie', async () => {
    const revoke = vi.fn().mockResolvedValue(undefined);
    const sessions = { revoke } as unknown as OpaqueSessionService;
    const header = vi.fn();
    const controller = new SessionController(
      authentication({ authenticate: vi.fn() }),
      sessions,
    );
    await controller.logout(
      {
        headers: { cookie: `__Host-seshat_session=${'a'.repeat(43)}` },
      } as FastifyRequest,
      { header } as unknown as FastifyReply,
    );
    expect(revoke).toHaveBeenCalledWith('a'.repeat(43));
    expect(header).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining('Max-Age=0'),
    );
  });

  it('checks the active server session for browser refresh', async () => {
    const resolve = vi.fn().mockResolvedValue('user-id');
    const controller = new SessionController(
      authentication({ authenticate: vi.fn() }),
      { resolve } as unknown as OpaqueSessionService,
    );
    await controller.check({
      headers: { cookie: `__Host-seshat_session=${'a'.repeat(43)}` },
    } as FastifyRequest);
    expect(resolve).toHaveBeenCalledWith('a'.repeat(43));
  });

  it('clears an expired or absent cookie during logout', async () => {
    const revoke = vi.fn();
    const header = vi.fn();
    const controller = new SessionController(
      authentication({ authenticate: vi.fn() }),
      { revoke } as unknown as OpaqueSessionService,
    );
    await controller.logout(
      { headers: {} } as FastifyRequest,
      { header } as unknown as FastifyReply,
    );
    expect(revoke).not.toHaveBeenCalled();
    expect(header).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining('Max-Age=0'),
    );
  });

  it('rejects malformed cookies', () => {
    expect(readSessionCookie('__Host-seshat_session=short')).toBeUndefined();
  });
});

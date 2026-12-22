import { afterEach, describe, expect, it, vi } from 'vitest';

import { DELETE } from './route';

const cookie = `__Host-seshat_session=${'a'.repeat(43)}`;
const expiredCookie =
  '__Host-seshat_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
const sessionId = '6b0f6f0e-3c1d-4a52-9d55-0f3f5a1c2b01';

afterEach(() => {
  vi.unstubAllGlobals();
});

function close(
  id: string,
  headers: Record<string, string> = { Cookie: cookie },
): Promise<Response> {
  return DELETE(
    new Request('http://localhost/api/auth/sessions/one', {
      method: 'DELETE',
      headers,
    }),
    { params: Promise.resolve({ sessionId: id }) },
  );
}

describe('closure of one session proxy', () => {
  it.each(['not-a-uuid', '../others', `${sessionId}/x`])(
    'refuses the id %s locally',
    async (id) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      expect((await close(id)).status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('refuses a request without session or from another origin', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect((await close(sessionId, {})).status).toBe(401);
    expect(
      (
        await close(sessionId, {
          Cookie: cookie,
          Origin: 'https://attacker.example.test',
        })
      ).status,
    ).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes another session and keeps the current cookie', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const response = await close(sessionId);
    expect(response.status).toBe(204);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pathname: `/api/v1/auth/sessions/${sessionId}`,
      }),
      expect.objectContaining({
        headers: { Cookie: cookie },
        method: 'DELETE',
      }),
    );
  });

  it('relays the expired cookie when the current session is closed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': expiredCookie },
        }),
      ),
    );
    const response = await close(sessionId);
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toBe(expiredCookie);
  });

  it('never relays another cookie', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 204,
          headers: { 'Set-Cookie': 'provider_token=secret' },
        }),
      ),
    );
    const response = await close(sessionId);
    expect(response.status).toBe(503);
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  it.each([401, 404, 503])('keeps the upstream status %i', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status })),
    );
    expect((await close(sessionId)).status).toBe(status);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DELETE } from './route';

const cookie = `__Host-seshat_session=${'a'.repeat(43)}`;
const expiredCookie =
  '__Host-seshat_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';

afterEach(() => {
  vi.unstubAllGlobals();
});

function request(
  headers: Record<string, string> = { Cookie: cookie },
): Request {
  return new Request('http://localhost/api/auth/sessions/all', {
    method: 'DELETE',
    headers,
  });
}

function stubUpstream(
  status: number,
  setCookie?: string,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(null, {
      status,
      ...(setCookie === undefined
        ? {}
        : { headers: { 'Set-Cookie': setCookie } }),
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('closure of every session proxy', () => {
  it('requires a valid session cookie', async () => {
    const fetchMock = stubUpstream(204, expiredCookie);
    expect((await DELETE(request({}))).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a request from another origin', async () => {
    const fetchMock = stubUpstream(204, expiredCookie);
    const response = await DELETE(
      request({ Cookie: cookie, Origin: 'https://attacker.example.test' }),
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes every session and relays the expired cookie', async () => {
    const fetchMock = stubUpstream(204, expiredCookie);
    const response = await DELETE(
      request({ Cookie: `${cookie}; other=secret` }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toBe(expiredCookie);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/api/v1/auth/sessions/all' }),
      expect.objectContaining({
        headers: { Cookie: cookie },
        method: 'DELETE',
      }),
    );
  });

  it.each([
    ['missing', undefined],
    [
      'a login cookie',
      `${cookie}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`,
    ],
    ['another cookie', 'provider_token=secret'],
    ['an extra cookie', `${expiredCookie}, provider_token=secret`],
  ])('never relays %s as the expired cookie', async (_label, setCookie) => {
    stubUpstream(204, setCookie);
    const response = await DELETE(request());
    expect(response.status).toBe(503);
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  it.each([401, 503])('keeps the upstream status %i', async (status) => {
    stubUpstream(status, expiredCookie);
    const response = await DELETE(request());
    expect(response.status).toBe(status);
    expect(response.headers.has('set-cookie')).toBe(false);
  });

  it('answers 503 when the API cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    expect((await DELETE(request())).status).toBe(503);
  });
});

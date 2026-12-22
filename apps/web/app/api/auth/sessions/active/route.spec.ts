import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET } from './route';

const cookie = `__Host-seshat_session=${'a'.repeat(43)}`;
const url = 'http://localhost/api/auth/sessions/active';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('active session list proxy', () => {
  it('requires a valid session cookie', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect((await GET(new Request(url))).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards only the session cookie and never caches the list', async () => {
    const list = { items: [] };
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json(list, {
        headers: { 'Set-Cookie': 'provider_token=secret' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const response = await GET(
      new Request(url, { headers: { Cookie: `${cookie}; other=secret` } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(await response.json()).toEqual(list);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/api/v1/auth/sessions/active' }),
      expect.objectContaining({ headers: { Cookie: cookie }, method: 'GET' }),
    );
  });

  it.each([401, 503])('keeps the upstream status %i', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('secret detail', { status })),
    );
    const response = await GET(
      new Request(url, { headers: { Cookie: cookie } }),
    );
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('secret');
  });
});

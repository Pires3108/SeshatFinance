import { afterEach, expect, it, vi } from 'vitest';

import { GET } from './route';

const endpoint = 'http://localhost:3000/api/wealth-overview';
const session = `__Host-seshat_session=${'a'.repeat(43)}`;

afterEach(() => vi.unstubAllGlobals());

it('blocks anonymous access before contacting the wealth API', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  const response = await GET(new Request(endpoint));

  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(fetch).not.toHaveBeenCalled();
});

it('forwards the session only and does not cache the wealth response', async () => {
  const body = { empty: false, metrics: { netWorth: { amount: null } } };
  const fetch = vi.fn().mockResolvedValue(Response.json(body));
  vi.stubGlobal('fetch', fetch);

  const response = await GET(
    new Request(endpoint, { headers: { cookie: `theme=dark; ${session}` } }),
  );

  const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(url.pathname).toBe('/api/v1/wealth-overview');
  expect(init).toEqual({
    cache: 'no-store',
    headers: { Cookie: session },
    method: 'GET',
  });
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual(body);
});

import { afterEach, expect, it, vi } from 'vitest';

import { GET } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;

afterEach(() => vi.unstubAllGlobals());

it('forwards a read-only list request with the session only', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json([]));
  vi.stubGlobal('fetch', fetch);

  const response = await GET(
    new Request('http://localhost:3000/api/counterparties', {
      headers: { cookie: session },
    }),
  );

  const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(url.pathname).toBe('/api/v1/counterparties');
  expect(init).toEqual({
    cache: 'no-store',
    headers: { Cookie: session },
    method: 'GET',
  });
  expect(response.status).toBe(200);
});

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

it('forwards only the trash filter', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json([]));
  vi.stubGlobal('fetch', fetch);

  const response = await GET(
    new Request('http://localhost:3000/api/counterparties?status=eliminated', {
      headers: { cookie: session },
    }),
  );

  const [url] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(url.pathname).toBe('/api/v1/counterparties');
  expect(url.search).toBe('?status=eliminated');
  expect(response.status).toBe(200);
});

it.each(['?status=merged', '?status=eliminated&x=1', '?other=1'])(
  'rejects the query %s without calling the API',
  async (query) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request(`http://localhost:3000/api/counterparties${query}`, {
        headers: { cookie: session },
      }),
    );

    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  },
);

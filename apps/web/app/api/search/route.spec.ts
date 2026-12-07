import { afterEach, expect, it, vi } from 'vitest';

import { POST } from './route';

const endpoint = 'http://localhost:3000/api/search';
const session = `__Host-seshat_session=${'a'.repeat(43)}`;

afterEach(() => vi.unstubAllGlobals());

function searchRequest(body: string): Request {
  return new Request(endpoint, {
    body,
    headers: { cookie: session, 'content-type': 'application/json' },
    method: 'POST',
  });
}

it('blocks anonymous searches before contacting the API', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  const response = await POST(
    new Request(endpoint, { body: '{"term":"viagem"}', method: 'POST' }),
  );

  expect(response.status).toBe(401);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps the term in the body and out of the upstream URL', async () => {
  const page = { items: [], nextCursor: null };
  const fetch = vi.fn().mockResolvedValue(Response.json(page));
  vi.stubGlobal('fetch', fetch);
  const body = JSON.stringify({ includeTrash: true, term: 'Viagem à praia' });

  const response = await POST(searchRequest(body));

  const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
  expect(url.pathname).toBe('/api/v1/search');
  expect(url.search).toBe('');
  expect(url.href).not.toMatch(/viagem/iu);
  expect(init).toEqual({
    body,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Cookie: session },
    method: 'POST',
  });
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toEqual(page);
});

it('reports the owner rate limit as 429 without echoing the upstream body', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { error: { code: 'RATE_LIMITED', message: 'term=segredo' } },
          { status: 429 },
        ),
      ),
  );

  const response = await POST(searchRequest('{"term":"segredo"}'));

  expect(response.status).toBe(429);
  await expect(response.json()).resolves.toEqual({ error: 'rate_limited' });
});

it('rejects a body that is not JSON before contacting the API', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  const response = await POST(searchRequest('term=viagem'));

  expect(response.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});

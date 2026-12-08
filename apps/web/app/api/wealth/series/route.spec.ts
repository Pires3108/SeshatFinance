import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const ACCOUNT = '1f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const CATEGORY = '2f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const BASE = 'granularity=month&from=2025-01-01&to=2026-01-01';

function browserRequest(search: string, cookie = session): Request {
  return new Request(`http://localhost:3000/api/wealth/series?${search}`, {
    headers: { cookie: `theme=dark; ${cookie}` },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('wealth series browser proxy', () => {
  it('forwards only the allowed keys with the session cookie', async () => {
    const body = {
      granularity: 'month',
      from: '2025-01-01',
      to: '2026-01-01',
      series: [],
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      browserRequest(
        `${BASE}&accountId=${ACCOUNT}&accountId=${CATEGORY}&categoryId=${CATEGORY}`,
      ),
    );

    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/wealth/series');
    expect(url.searchParams.get('granularity')).toBe('month');
    expect(url.searchParams.getAll('accountId')).toEqual([ACCOUNT, CATEGORY]);
    expect(url.searchParams.getAll('categoryId')).toEqual([CATEGORY]);
    expect(init).toEqual({
      cache: 'no-store',
      headers: { Cookie: session },
      method: 'GET',
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual(body);
  });

  it.each([
    ['an unknown key', `${BASE}&description=Aluguel`],
    ['an amount', `${BASE}&amount=10.00`],
    ['a missing granularity', 'from=2025-01-01&to=2026-01-01'],
    [
      'an unknown granularity',
      'granularity=week&from=2025-01-01&to=2025-02-01',
    ],
    ['a missing period', 'granularity=year'],
    ['a malformed date', 'granularity=month&from=2025-1-01&to=2025-02-01'],
    ['a malformed id', `${BASE}&categoryId=abc`],
    ['a repeated granularity', `${BASE}&granularity=year`],
    [
      'more than 50 ids',
      `${BASE}&${Array.from({ length: 51 }, () => `accountId=${ACCOUNT}`).join('&')}`,
    ],
  ])('refuses %s before contacting the API', async (_, search) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(browserRequest(search));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_input' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('blocks anonymous requests before contacting the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request(`http://localhost:3000/api/wealth/series?${BASE}`),
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('maps an upstream 400 (too many buckets) without echoing its body', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { error: { code: 'BAD_REQUEST', message: 'Too many buckets.' } },
            { status: 400 },
          ),
        ),
    );

    const response = await GET(
      browserRequest('granularity=month&from=2020-01-01&to=2026-01-01'),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_input' });
  });
});

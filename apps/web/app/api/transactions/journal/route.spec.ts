import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const ACCOUNT = '1f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const OTHER = '2f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const PERIOD = 'from=2026-11-01&to=2026-12-01';

function browserRequest(search: string, cookie = session): Request {
  return new Request(
    `http://localhost:3000/api/transactions/journal?${search}`,
    {
      headers: { cookie: `theme=dark; ${cookie}` },
    },
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('journal browser proxy', () => {
  it('forwards only the allowed filters with the session cookie', async () => {
    const page = { items: [], nextCursor: null, totals: [] };
    const fetch = vi.fn().mockResolvedValue(Response.json(page));
    vi.stubGlobal('fetch', fetch);
    const search = [
      PERIOD,
      `accountId=${ACCOUNT}`,
      `accountId=${OTHER}`,
      `categoryId=${ACCOUNT}`,
      `counterpartyId=${ACCOUNT}`,
      `costCenterId=${ACCOUNT}`,
      `tagId=${ACCOUNT}`,
      'kind=expense',
      'debt=true',
      'installment=false',
      'subscription=true',
      'lifecycle=trashed',
      'sort=amount',
      'direction=desc',
      'limit=50',
      'cursor=amount~desc~BRL~2~-1000~' + ACCOUNT,
    ].join('&');

    const response = await GET(browserRequest(search));

    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/transactions/journal');
    expect(url.searchParams.getAll('accountId')).toEqual([ACCOUNT, OTHER]);
    expect(url.searchParams.get('cursor')).toBe(
      `amount~desc~BRL~2~-1000~${ACCOUNT}`,
    );
    expect(init.headers).toEqual({ Cookie: session });
    expect(init.method).toBe('GET');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual(page);
  });

  it.each([
    ['an unknown key', `${PERIOD}&description=Aluguel`],
    ['an amount', `${PERIOD}&amount=150.00`],
    ['a missing period', `accountId=${ACCOUNT}`],
    ['a malformed date', 'from=2026-11-1&to=2026-12-01'],
    ['a malformed id', `${PERIOD}&accountId=abc`],
    ['a repeated single key', `${PERIOD}&kind=income&kind=expense`],
    ['an unknown enum', `${PERIOD}&lifecycle=deleted`],
    ['a page above 200', `${PERIOD}&limit=201`],
    ['a cursor with unsafe characters', `${PERIOD}&cursor=a%2Fb`],
    [
      'more than 50 ids',
      `${PERIOD}&${Array.from({ length: 51 }, () => `tagId=${ACCOUNT}`).join('&')}`,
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
      new Request(`http://localhost:3000/api/transactions/journal?${PERIOD}`),
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never echoes an upstream error body', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { error: { code: 'BAD_REQUEST', message: 'Invalid cursor.' } },
            { status: 400 },
          ),
        ),
    );

    const response = await GET(browserRequest(`${PERIOD}&cursor=date~asc`));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_input' });
  });
});

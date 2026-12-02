import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET as archived } from '../archived/route';
import { GET as pending } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;

function browserRequest(url: string): Request {
  return new Request(`http://localhost:3000${url}`, {
    headers: { cookie: `theme=dark; ${session}` },
  });
}

function envelope(code: string, status: number): Response {
  return Response.json(
    { error: { code, correlationId: 'c-1', message: 'interno' } },
    { status },
  );
}

afterEach(() => vi.unstubAllGlobals());

describe.each([
  ['pending', pending],
  ['archived', archived],
] as const)('%s occurrences browser proxy', (list, GET) => {
  it('forwards cursor and limit with only the session cookie', async () => {
    const page = { items: [], nextCursor: null };
    const fetch = vi.fn().mockResolvedValue(Response.json(page));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      browserRequest(
        `/api/forecast/occurrences/${list}?cursor=abc_-.~=&limit=20`,
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(page);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/forecast/occurrences/${list}`);
    expect(url.searchParams.get('cursor')).toBe('abc_-.~=');
    expect(url.searchParams.get('limit')).toBe('20');
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('reads the first page without a query', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ items: [], nextCursor: null }));
    vi.stubGlobal('fetch', fetch);

    await GET(browserRequest(`/api/forecast/occurrences/${list}`));

    const [url] = fetch.mock.calls[0] as [URL];
    expect(url.search).toBe('');
  });

  it('refuses a bad limit, a bad cursor or an unknown parameter', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    for (const query of [
      'limit=0',
      'limit=101',
      'limit=1.5',
      'limit=abc',
      'cursor=',
      'cursor=a%20b',
      `cursor=${'a'.repeat(513)}`,
      'limit=10&limit=20',
      'from=2026-12-01',
    ]) {
      const response = await GET(
        browserRequest(`/api/forecast/occurrences/${list}?${query}`),
      );
      expect(response.status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('propagates allow-listed codes and hides the others', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(envelope('FORECAST_TOO_MANY_RULES', 422)),
    );
    const known = await GET(
      browserRequest(`/api/forecast/occurrences/${list}`),
    );
    expect(known.status).toBe(422);
    await expect(known.json()).resolves.toEqual({
      code: 'FORECAST_TOO_MANY_RULES',
      error: 'unprocessable',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(envelope('INVALID_CURSOR', 400)),
    );
    const hidden = await GET(
      browserRequest(`/api/forecast/occurrences/${list}`),
    );
    expect(hidden.status).toBe(400);
    await expect(hidden.json()).resolves.toEqual({ error: 'invalid_input' });
  });

  it('refuses a request without the session cookie', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request(`http://localhost:3000/api/forecast/occurrences/${list}`),
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

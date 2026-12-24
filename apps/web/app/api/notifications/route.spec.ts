import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST as read } from './[notificationId]/read/route';
import { GET as target } from './[notificationId]/target/route';
import { GET } from './route';
import { GET as unreadCount } from './unread-count/route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const notificationId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
const params = { params: Promise.resolve({ notificationId }) };
const invalid = { params: Promise.resolve({ notificationId: '../accounts' }) };

function browserRequest(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost:3000/api/notifications${path}`, {
    ...init,
    headers: { cookie: `theme=dark; ${session}` },
  });
}

function stubApi(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetch = vi
    .fn()
    .mockImplementation(() => Promise.resolve(Response.json(body, { status })));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function call(fetch: ReturnType<typeof vi.fn>): [URL, RequestInit] {
  return fetch.mock.calls[0] as [URL, RequestInit];
}

afterEach(() => vi.unstubAllGlobals());

describe('notification browser proxy', () => {
  it('lists every notification with only the session cookie', async () => {
    const page = { items: [], nextCursor: null };
    const fetch = stubApi(page);

    const response = await GET(browserRequest(''));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual(page);
    const [url, init] = call(fetch);
    expect(url.pathname).toBe('/api/v1/notifications');
    expect(url.search).toBe('');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('forwards the unread filter, the limit and the cursor unchanged', async () => {
    const fetch = stubApi({ items: [], nextCursor: null });
    const cursor = `2026-12-22T12:00:00.000Z~${notificationId}`;

    await GET(
      browserRequest(
        `?unread=true&limit=20&cursor=${encodeURIComponent(cursor)}`,
      ),
    );

    const [url] = call(fetch);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      cursor,
      limit: '20',
      unread: 'true',
    });
  });

  it.each([
    '?unread=false',
    '?unread=true&unread=true',
    '?limit=0',
    '?limit=101',
    '?cursor=',
    `?cursor=${'a'.repeat(101)}`,
    '?cursor=a%2Fb',
    '?ownerId=1',
  ])('refuses the query %s before calling the API', async (query) => {
    const fetch = stubApi({});

    const response = await GET(browserRequest(query));

    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads the unread count', async () => {
    const fetch = stubApi({ unread: 2 });

    const response = await unreadCount(browserRequest('/unread-count'));

    await expect(response.json()).resolves.toEqual({ unread: 2 });
    expect(call(fetch)[0].pathname).toBe('/api/v1/notifications/unread-count');
  });

  it.each([undefined, 'not json', '{"readAt":"2020-01-01"}'])(
    'marks as read with an empty object whatever the browser sent (%s)',
    async (body) => {
      const fetch = stubApi({ id: notificationId });

      const response = await read(
        browserRequest(`/${notificationId}/read`, {
          method: 'POST',
          ...(body === undefined ? {} : { body }),
        }),
        params,
      );

      expect(response.status).toBe(200);
      const [url, init] = call(fetch);
      expect(url.pathname).toBe(`/api/v1/notifications/${notificationId}/read`);
      expect(init.method).toBe('POST');
      expect(init.body).toBe('{}');
      expect(init.headers).toEqual({
        'Content-Type': 'application/json',
        Cookie: session,
      });
    },
  );

  it('resolves the target without marking as read', async () => {
    const fetch = stubApi({ status: 'unavailable' });

    const response = await target(
      browserRequest(`/${notificationId}/target`),
      params,
    );

    await expect(response.json()).resolves.toEqual({ status: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = call(fetch);
    expect(url.pathname).toBe(`/api/v1/notifications/${notificationId}/target`);
    expect(init.method).toBe('GET');
  });

  it('refuses an id that is not a UUID before calling the API', async () => {
    const fetch = stubApi({});

    const responses = await Promise.all([
      read(browserRequest('/x/read', { method: 'POST' }), invalid),
      target(browserRequest('/x/target'), invalid),
    ]);

    expect(responses.map((response) => response.status)).toEqual([404, 404]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('asks for a session before calling the API', async () => {
    const fetch = stubApi({});
    const anonymous = (method: string): Request =>
      new Request('http://localhost:3000/api/notifications', { method });

    const responses = await Promise.all([
      GET(anonymous('GET')),
      unreadCount(anonymous('GET')),
      read(anonymous('POST'), params),
      target(anonymous('GET'), params),
    ]);

    expect(responses.map((response) => response.status)).toEqual([
      401, 401, 401, 401,
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('maps a missing notification without echoing the upstream body', async () => {
    stubApi({ error: { message: 'internal detail' } }, 404);

    const response = await target(
      browserRequest(`/${notificationId}/target`),
      params,
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'not_found' });
  });
});

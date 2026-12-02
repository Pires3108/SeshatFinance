import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST as lifecycle } from './[eventId]/lifecycle/route';
import { POST as reschedule } from './[eventId]/reschedule/route';
import { GET as getOne, PATCH } from './[eventId]/route';
import { GET, POST } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const eventId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
const key = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';

function browserRequest(
  url: string,
  init: RequestInit & { extra?: Record<string, string> } = {},
): Request {
  const { extra = {}, ...rest } = init;
  return new Request(`http://localhost:3000${url}`, {
    ...rest,
    headers: { cookie: `theme=dark; ${session}`, ...extra },
  });
}

const params = { params: Promise.resolve({ eventId }) };

afterEach(() => vi.unstubAllGlobals());

describe('forecast event browser proxy', () => {
  it('lists the active events forwarding only the session cookie', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json([{ id: eventId }]));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(browserRequest('/api/forecast-events'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([{ id: eventId }]);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/forecast-events');
    expect(url.search).toBe('');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('forwards a known lifecycle filter and refuses others', async () => {
    const fetch = vi.fn().mockImplementation(() => Response.json([]));
    vi.stubGlobal('fetch', fetch);

    for (const lifecycleName of ['active', 'archived', 'trashed', 'realized']) {
      const response = await GET(
        browserRequest(`/api/forecast-events?lifecycle=${lifecycleName}`),
      );
      expect(response.status).toBe(200);
    }
    const [url] = fetch.mock.calls[1] as [URL];
    expect(url.search).toBe('?lifecycle=archived');

    const invalid = await GET(
      browserRequest('/api/forecast-events?lifecycle=ended'),
    );
    expect(invalid.status).toBe(400);
    const [realizedUrl] = fetch.mock.calls[3] as [URL];
    expect(realizedUrl.search).toBe('?lifecycle=realized');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('requires a UUID v4 Idempotency-Key to create and forwards it', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ id: eventId }, { status: 201 }));
    vi.stubGlobal('fetch', fetch);

    const missing = await POST(
      browserRequest('/api/forecast-events', { body: '{}', method: 'POST' }),
    );
    expect(missing.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await POST(
      browserRequest('/api/forecast-events', {
        body: '{}',
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(201);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/forecast-events');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'Idempotency-Key': key,
    });
  });

  it('forwards If-Match on reschedule and refuses a malformed one', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ id: eventId }));
    vi.stubGlobal('fetch', fetch);

    const malformed = await reschedule(
      browserRequest(`/api/forecast-events/${eventId}/reschedule`, {
        body: JSON.stringify({ due: null }),
        extra: { 'if-match': 'abc' },
        method: 'POST',
      }),
      params,
    );
    expect(malformed.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    await reschedule(
      browserRequest(`/api/forecast-events/${eventId}/reschedule`, {
        body: JSON.stringify({ dueOn: '2027-02-01' }),
        extra: { 'if-match': '3' },
        method: 'POST',
      }),
      params,
    );
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/forecast-events/${eventId}/reschedule`);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'If-Match': '3',
    });
  });

  it('forwards If-Match on lifecycle and PATCH', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(() => Response.json({ id: eventId }));
    vi.stubGlobal('fetch', fetch);

    await lifecycle(
      browserRequest(`/api/forecast-events/${eventId}/lifecycle`, {
        body: JSON.stringify({ action: 'archive' }),
        extra: { 'if-match': '2' },
        method: 'POST',
      }),
      params,
    );
    await PATCH(
      browserRequest(`/api/forecast-events/${eventId}`, {
        body: JSON.stringify({ description: 'Bônus' }),
        extra: { 'if-match': '"4"' },
        method: 'PATCH',
      }),
      params,
    );
    const [lifecycleUrl, lifecycleInit] = fetch.mock.calls[0] as [
      URL,
      RequestInit,
    ];
    expect(lifecycleUrl.pathname).toBe(
      `/api/v1/forecast-events/${eventId}/lifecycle`,
    );
    expect(lifecycleInit.headers).toMatchObject({ 'If-Match': '2' });
    const [patchUrl, patchInit] = fetch.mock.calls[1] as [URL, RequestInit];
    expect(patchUrl.pathname).toBe(`/api/v1/forecast-events/${eventId}`);
    expect(patchInit.method).toBe('PATCH');
    expect(patchInit.headers).toMatchObject({ 'If-Match': '"4"' });
  });

  it('maps 428, 409, 404 and 422 without echoing the upstream body', async () => {
    for (const [status, error] of [
      [428, 'precondition_required'],
      [409, 'conflict'],
      [404, 'not_found'],
      [422, 'unprocessable'],
    ] as const) {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ error: { internal: 'detail' } }, { status }),
          ),
      );
      const response = await lifecycle(
        browserRequest(`/api/forecast-events/${eventId}/lifecycle`, {
          body: JSON.stringify({ action: 'trash' }),
          method: 'POST',
        }),
        params,
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
    }
  });

  it('passes through only the realized-event conflict code', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(() =>
          Response.json(
            { error: { code: 'FORECAST_OCCURRENCE_ALREADY_RESOLVED' } },
            { status: 409 },
          ),
        ),
    );
    for (const call of [
      () =>
        lifecycle(
          browserRequest(`/api/forecast-events/${eventId}/lifecycle`, {
            body: JSON.stringify({ action: 'archive' }),
            extra: { 'if-match': '2' },
            method: 'POST',
          }),
          params,
        ),
      () =>
        reschedule(
          browserRequest(`/api/forecast-events/${eventId}/reschedule`, {
            body: JSON.stringify({ due: null }),
            extra: { 'if-match': '2' },
            method: 'POST',
          }),
          params,
        ),
      () =>
        PATCH(
          browserRequest(`/api/forecast-events/${eventId}`, {
            body: JSON.stringify({ description: 'Bônus' }),
            extra: { 'if-match': '2' },
            method: 'PATCH',
          }),
          params,
        ),
    ]) {
      const response = await call();
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: 'FORECAST_OCCURRENCE_ALREADY_RESOLVED',
        error: 'conflict',
      });
    }
  });

  it('rejects a non-uuid event id before calling the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const read = await getOne(browserRequest('/api/forecast-events/nope'), {
      params: Promise.resolve({ eventId: 'nope' }),
    });
    const moved = await reschedule(
      browserRequest('/api/forecast-events/nope/reschedule', {
        body: JSON.stringify({ due: null }),
        method: 'POST',
      }),
      { params: Promise.resolve({ eventId: 'nope' }) },
    );

    expect(read.status).toBe(404);
    expect(moved.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a request without the session cookie', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request('http://localhost:3000/api/forecast-events'),
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

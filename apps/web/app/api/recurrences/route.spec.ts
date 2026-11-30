import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST as lifecycle } from './[ruleId]/lifecycle/route';
import { POST as pause } from './[ruleId]/pause/route';
import { PATCH } from './[ruleId]/route';
import { GET, POST } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const ruleId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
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

const params = { params: Promise.resolve({ ruleId }) };

afterEach(() => vi.unstubAllGlobals());

describe('recurrence browser proxy', () => {
  it('lists the rules forwarding only the session cookie', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json([{ id: ruleId }]));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(browserRequest('/api/recurrences'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([{ id: ruleId }]);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/recurrences');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('requires a UUID v4 Idempotency-Key to create and forwards it', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ id: ruleId }, { status: 201 }));
    vi.stubGlobal('fetch', fetch);

    const missing = await POST(
      browserRequest('/api/recurrences', { body: '{}', method: 'POST' }),
    );
    expect(missing.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await POST(
      browserRequest('/api/recurrences', {
        body: '{}',
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(201);
    const [, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'Idempotency-Key': key,
    });
  });

  it('forwards If-Match on pause and refuses a malformed one', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ id: ruleId }));
    vi.stubGlobal('fetch', fetch);

    const malformed = await pause(
      browserRequest(`/api/recurrences/${ruleId}/pause`, {
        body: JSON.stringify({ from: '2027-02-01' }),
        extra: { 'if-match': 'abc' },
        method: 'POST',
      }),
      params,
    );
    expect(malformed.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    await pause(
      browserRequest(`/api/recurrences/${ruleId}/pause`, {
        body: JSON.stringify({ from: '2027-02-01' }),
        extra: { 'if-match': '3' },
        method: 'POST',
      }),
      params,
    );
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/recurrences/${ruleId}/pause`);
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'If-Match': '3',
    });
  });

  it('maps 428, 409 and 422 without echoing the upstream body', async () => {
    for (const [status, error] of [
      [428, 'precondition_required'],
      [409, 'conflict'],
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
      const response = await PATCH(
        browserRequest(`/api/recurrences/${ruleId}`, {
          body: JSON.stringify({ effectiveFrom: '2027-02-01' }),
          method: 'PATCH',
        }),
        params,
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
    }
  });

  it('rejects a non-uuid rule id before calling the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await lifecycle(
      browserRequest('/api/recurrences/nope/lifecycle', {
        body: JSON.stringify({ action: 'end' }),
        method: 'POST',
      }),
      { params: Promise.resolve({ ruleId: 'nope' }) },
    );

    expect(response.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('recurrence list filter', () => {
  it('forwards a known lifecycle filter and refuses others', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', fetch);

    const trashed = await GET(
      browserRequest('/api/recurrences?lifecycle=trashed'),
    );
    expect(trashed.status).toBe(200);
    const [url] = fetch.mock.calls[0] as [URL];
    expect(url.pathname).toBe('/api/v1/recurrences');
    expect(url.search).toBe('?lifecycle=trashed');

    const invalid = await GET(browserRequest('/api/recurrences?lifecycle=x'));
    expect(invalid.status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

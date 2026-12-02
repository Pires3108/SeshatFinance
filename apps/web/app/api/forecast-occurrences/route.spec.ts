import { afterEach, describe, expect, it, vi } from 'vitest';

import { DELETE, POST } from './[occurrenceId]/realization/route';
import { GET } from './[occurrenceId]/route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const occurrenceId = 'r.c722103a-e28a-482c-b6e9-e3320d8a44e3.1.2026-12-01';
const key = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';
const params = { params: Promise.resolve({ occurrenceId }) };
const body = JSON.stringify({
  accountId: '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b',
  amount: '55.00',
  occurredOn: '2026-12-01',
});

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

function envelope(code: string, status: number): Response {
  return Response.json(
    { error: { code, correlationId: 'c-1', message: 'interno' } },
    { status },
  );
}

const realizationUrl = `/api/forecast-occurrences/${occurrenceId}/realization`;

afterEach(() => vi.unstubAllGlobals());

describe('forecast occurrence browser proxy', () => {
  it('reads one occurrence forwarding only the session cookie', async () => {
    const detail = { id: occurrenceId, state: 'projected' };
    const fetch = vi.fn().mockResolvedValue(Response.json(detail));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      browserRequest(`/api/forecast-occurrences/${occurrenceId}`),
      params,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(detail);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/forecast-occurrences/${occurrenceId}`);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('propagates a missing or foreign occurrence on read as 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(envelope('FORECAST_OCCURRENCE_NOT_FOUND', 404)),
    );

    const response = await GET(
      browserRequest(`/api/forecast-occurrences/${occurrenceId}`),
      params,
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      code: 'FORECAST_OCCURRENCE_NOT_FOUND',
      error: 'not_found',
    });
  });

  it('refuses a malformed occurrence id before calling the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    for (const id of ['R.ABC', '../accounts', 'a b', 'x'.repeat(129), '']) {
      const context = { params: Promise.resolve({ occurrenceId: id }) };
      const read = await GET(
        browserRequest('/api/forecast-occurrences/x'),
        context,
      );
      const recorded = await POST(
        browserRequest('/api/forecast-occurrences/x/realization', {
          body,
          extra: { 'idempotency-key': key },
          method: 'POST',
        }),
        context,
      );
      const undone = await DELETE(
        browserRequest('/api/forecast-occurrences/x/realization', {
          extra: { 'if-match': '1' },
          method: 'DELETE',
        }),
        context,
      );
      expect([read.status, recorded.status, undone.status]).toEqual([
        404, 404, 404,
      ]);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires a UUID v4 Idempotency-Key to record and forwards it with the body', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { id: occurrenceId, state: 'confirmed' },
          { status: 201 },
        ),
      );
    vi.stubGlobal('fetch', fetch);

    const missing = await POST(
      browserRequest(realizationUrl, { body, method: 'POST' }),
      params,
    );
    expect(missing.status).toBe(400);
    const notV4 = await POST(
      browserRequest(realizationUrl, {
        body,
        extra: { 'idempotency-key': 'c722103a-e28a-182c-b6e9-e3320d8a44e3' },
        method: 'POST',
      }),
      params,
    );
    expect(notV4.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await POST(
      browserRequest(realizationUrl, {
        body,
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
      params,
    );
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: occurrenceId,
      state: 'confirmed',
    });
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/forecast-occurrences/${occurrenceId}/realization`,
    );
    expect(init.method).toBe('POST');
    expect(init.body).toBe(body);
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'Idempotency-Key': key,
    });
  });

  it('forwards If-Match to undo and refuses a malformed one', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ id: occurrenceId }));
    vi.stubGlobal('fetch', fetch);

    const malformed = await DELETE(
      browserRequest(realizationUrl, {
        extra: { 'if-match': 'abc' },
        method: 'DELETE',
      }),
      params,
    );
    expect(malformed.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await DELETE(
      browserRequest(realizationUrl, {
        extra: { 'if-match': '"2"' },
        method: 'DELETE',
      }),
      params,
    );
    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/forecast-occurrences/${occurrenceId}/realization`,
    );
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ Cookie: session, 'If-Match': '"2"' });
  });

  it('passes through only the allow-listed public error codes', async () => {
    for (const [code, status, error] of [
      ['FORECAST_OCCURRENCE_NOT_FOUND', 404, 'not_found'],
      ['FORECAST_OCCURRENCE_ALREADY_RESOLVED', 409, 'conflict'],
      ['FORECAST_REALIZATION_FUTURE_DATE', 422, 'unprocessable'],
      ['FORECAST_REALIZATION_REFERENCE_UNAVAILABLE', 422, 'unprocessable'],
      ['UNPROCESSABLE_REQUEST', 422, 'unprocessable'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(envelope(code, status)));
      const response = await POST(
        browserRequest(realizationUrl, {
          body,
          extra: { 'idempotency-key': key },
          method: 'POST',
        }),
        params,
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ code, error });
    }

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(envelope('FORECAST_OCCURRENCE_NOT_REALIZED', 404)),
    );
    const undone = await DELETE(
      browserRequest(realizationUrl, {
        extra: { 'if-match': '1' },
        method: 'DELETE',
      }),
      params,
    );
    await expect(undone.json()).resolves.toEqual({
      code: 'FORECAST_OCCURRENCE_NOT_REALIZED',
      error: 'not_found',
    });

    for (const [code, status, error] of [
      ['CONFLICT', 409, 'conflict'],
      ['PRECONDITION_REQUIRED', 428, 'precondition_required'],
      ['SOMETHING_INTERNAL', 422, 'unprocessable'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(envelope(code, status)));
      const response = await DELETE(
        browserRequest(realizationUrl, { method: 'DELETE' }),
        params,
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
    }
  });

  it('refuses a request without the session cookie', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request(
        `http://localhost:3000/api/forecast-occurrences/${occurrenceId}`,
      ),
      params,
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

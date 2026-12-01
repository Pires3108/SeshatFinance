import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST as preview } from '../../recurrences/preview/route';
import { GET } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;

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

afterEach(() => vi.unstubAllGlobals());

describe('forecast occurrences browser proxy', () => {
  it('forwards only from and to with the session cookie', async () => {
    const body = {
      from: '2026-12-01',
      horizonEnd: '2027-12-01',
      occurrences: [],
      to: '2027-01-01',
      totals: [],
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      browserRequest('/api/forecast/occurrences?from=2026-12-01&to=2027-01-01'),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(body);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/forecast/occurrences');
    expect(url.search).toBe('?from=2026-12-01&to=2027-01-01');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('refuses unknown, repeated or malformed parameters before calling the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    for (const query of [
      '?from=2026-12-01&limit=5',
      '?from=2026-12-01&from=2026-12-02',
      '?to=amanha',
    ]) {
      const response = await GET(
        browserRequest(`/api/forecast/occurrences${query}`),
      );
      expect(response.status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes through only the allow-listed public error codes', async () => {
    for (const code of [
      'FORECAST_WINDOW_TOO_LARGE',
      'FORECAST_TOO_MANY_RULES',
      'UNPROCESSABLE_REQUEST',
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(envelope(code, 422)));
      const response = await GET(
        browserRequest('/api/forecast/occurrences?to=2027-01-01'),
      );
      expect(response.status).toBe(422);
      await expect(response.json()).resolves.toEqual({
        code,
        error: 'unprocessable',
      });
    }

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(envelope('SOMETHING_INTERNAL', 422)),
    );
    const other = await GET(browserRequest('/api/forecast/occurrences'));
    await expect(other.json()).resolves.toEqual({ error: 'unprocessable' });
  });

  it('requires the session cookie', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request('http://localhost:3000/api/forecast/occurrences'),
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('recurrence preview browser proxy', () => {
  it('posts the body without an Idempotency-Key and returns the dates', async () => {
    const result = { horizonEnd: '2027-12-01', occurrences: ['2027-01-31'] };
    const fetch = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal('fetch', fetch);

    const body = JSON.stringify({ amount: '10.00', frequency: 'monthly' });
    const response = await preview(
      browserRequest('/api/recurrences/preview', {
        body,
        extra: { 'idempotency-key': '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90' },
        method: 'POST',
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(result);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/recurrences/preview');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(body);
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
    });
  });

  it('refuses malformed JSON and hides the upstream 422 body', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(envelope('UNPROCESSABLE_REQUEST', 422));
    vi.stubGlobal('fetch', fetch);

    const malformed = await preview(
      browserRequest('/api/recurrences/preview', {
        body: '{',
        method: 'POST',
      }),
    );
    expect(malformed.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const impossible = await preview(
      browserRequest('/api/recurrences/preview', {
        body: '{}',
        method: 'POST',
      }),
    );
    expect(impossible.status).toBe(422);
    await expect(impossible.json()).resolves.toEqual({
      error: 'unprocessable',
    });
  });
});

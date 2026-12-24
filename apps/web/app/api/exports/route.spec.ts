import { afterEach, describe, expect, it, vi } from 'vitest';

import { POST as download } from './[exportId]/download/route';
import { DELETE as remove } from './[exportId]/route';
import { GET as list, POST as create } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const key = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';
const exportId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
const signature = 's'.repeat(43);
const signedUrl = `/api/v1/exports/${exportId}/file?expires=1766600000000&signature=${signature}`;
const params = { params: Promise.resolve({ exportId }) };

function request(
  path: string,
  method: string,
  init: Readonly<{ body?: string; headers?: Record<string, string> }> = {},
): Request {
  return new Request(`http://localhost:3000${path}`, {
    headers: { cookie: `theme=dark; ${session}`, ...init.headers },
    method,
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

function upstream(status: number, code: string): Response {
  return Response.json(
    { error: { code, correlationId: 'c-1', message: 'interno' } },
    { status },
  );
}

function fileResponse(headers: Record<string, string> = {}): Response {
  return new Response('{"data":{}}', {
    headers: {
      'content-disposition':
        'attachment; filename="seshat-exportacao-2026-12-24.json"',
      'content-length': '11',
      'content-type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('export request and list proxies', () => {
  it('lists with only the session cookie and tells when exports are off', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(upstream(404, 'NOT_FOUND'));
    vi.stubGlobal('fetch', fetch);
    const ok = await list(request('/api/exports', 'GET'));
    expect(await ok.json()).toEqual({ items: [] });
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/exports');
    expect(init.headers).toEqual({ Cookie: session });
    expect((await list(request('/api/exports', 'GET'))).status).toBe(404);
  });

  it('requires a UUID v4 Idempotency-Key and forwards it', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ id: exportId }, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    const body = '{"format":"json","sets":["tags"],"timeZone":"UTC"}';
    expect(
      (await create(request('/api/exports', 'POST', { body }))).status,
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    const accepted = await create(
      request('/api/exports', 'POST', {
        body,
        headers: { 'idempotency-key': key },
      }),
    );
    expect(accepted.status).toBe(202);
    const [, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(init.body).toBe(body);
    expect(init.headers).toMatchObject({ 'Idempotency-Key': key });
  });

  it.each([
    [409, 'EXPORT_ALREADY_ACTIVE'],
    [409, 'EXPORT_FILE_LIMIT'],
    [429, 'EXPORT_QUEUE_FULL'],
    [422, 'EXPORT_SCOPE_UNAVAILABLE'],
  ])('passes the allow-listed %i %s', async (status, code) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream(status, code)));
    const response = await create(
      request('/api/exports', 'POST', {
        body: '{}',
        headers: { 'idempotency-key': key },
      }),
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  });
});

describe('export deletion proxy', () => {
  it('forwards the deletion and refuses a malformed id', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const path = `/api/exports/${exportId}`;
    expect((await remove(request(path, 'DELETE'), params)).status).toBe(204);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/exports/${exportId}`);
    expect(init.method).toBe('DELETE');
    const bad = await remove(request(path, 'DELETE'), {
      params: Promise.resolve({ exportId: '../users' }),
    });
    expect(bad.status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('export download proxy', () => {
  const path = `/api/exports/${exportId}/download`;

  it('follows the signed link without showing it to the browser', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          expiresAt: '2026-12-24T12:00:00.000Z',
          url: signedUrl,
        }),
      )
      .mockResolvedValueOnce(fileResponse({ 'x-internal': signature }));
    vi.stubGlobal('fetch', fetch);
    const response = await download(request(path, 'POST'), params);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"data":{}}');
    expect(response.headers.get('cache-control')).toBe(
      'private, no-store, no-transform',
    );
    expect(response.headers.get('content-disposition')).toContain(
      'seshat-exportacao-2026-12-24.json',
    );
    expect(JSON.stringify([...response.headers])).not.toContain(signature);
    const calls = fetch.mock.calls as [URL, RequestInit][];
    expect(calls.map(([url, init]) => [init.method, url.pathname])).toEqual([
      ['POST', `/api/v1/exports/${exportId}/download-link`],
      ['GET', `/api/v1/exports/${exportId}/file`],
    ]);
    for (const [, init] of calls)
      expect(init.headers).toEqual({ Cookie: session });
  });

  it.each([
    `https://example.test/api/v1/exports/${exportId}/file?expires=1766600000000&signature=${signature}`,
    signedUrl.replace(exportId, key),
    `${signedUrl}&next=1`,
    42,
  ])('does not follow the unexpected link %s', async (url) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ url }));
    vi.stubGlobal('fetch', fetch);
    const response = await download(request(path, 'POST'), params);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('gives a plain 404 when the link or the file is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(upstream(404, 'NOT_FOUND'))
        .mockResolvedValueOnce(Response.json({ url: signedUrl }))
        .mockResolvedValueOnce(upstream(404, 'NOT_FOUND')),
    );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await download(request(path, 'POST'), params);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
  });

  it('refuses a missing session, a bad id and an unexpected file', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const anonymous = await download(
      new Request(`http://localhost:3000${path}`, { method: 'POST' }),
      params,
    );
    expect(anonymous.status).toBe(401);
    const bad = await download(request(path, 'POST'), {
      params: Promise.resolve({ exportId: 'x' }),
    });
    expect(bad.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    fetch
      .mockResolvedValueOnce(Response.json({ url: signedUrl }))
      .mockResolvedValueOnce(fileResponse({ 'content-type': 'text/html' }))
      .mockRejectedValueOnce(new Error('down'));
    expect((await download(request(path, 'POST'), params)).status).toBe(503);
    expect((await download(request(path, 'POST'), params)).status).toBe(503);
  });
});

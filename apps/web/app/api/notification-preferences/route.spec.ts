import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET, PUT } from './route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const url = 'http://localhost:3000/api/notification-preferences';
const body = JSON.stringify({
  types: {
    card_invoice: true,
    goal: true,
    negative_balance: false,
    obligation: true,
  },
});

function update(ifMatch?: string): Request {
  return new Request(url, {
    body,
    headers: {
      cookie: session,
      ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }),
    },
    method: 'PUT',
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('notification preferences browser proxy', () => {
  it('reads the preferences with only the session cookie', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ version: 1 }));
    vi.stubGlobal('fetch', fetch);

    const response = await GET(
      new Request(url, { headers: { cookie: session } }),
    );

    expect(response.status).toBe(200);
    const [target, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(target.pathname).toBe('/api/v1/notification-preferences');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('forwards the version read and the chosen types', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ version: 4 }));
    vi.stubGlobal('fetch', fetch);

    await PUT(update('"3"'));

    const [target, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(target.pathname).toBe('/api/v1/notification-preferences');
    expect(init.method).toBe('PUT');
    expect(init.body).toBe(body);
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'If-Match': '"3"',
    });
  });

  it('refuses a malformed version before calling the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    expect((await PUT(update('abc'))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'invalid_input'],
    [409, 'conflict'],
    [428, 'precondition_required'],
    [500, 'unavailable'],
  ])('maps %i without echoing the upstream body', async (status, error) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ error: { internal: 'detail' } }, { status }),
        ),
    );

    const response = await PUT(update('"3"'));

    await expect(response.json()).resolves.toEqual({ error });
  });
});

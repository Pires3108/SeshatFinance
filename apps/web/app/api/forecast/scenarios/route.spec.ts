import { afterEach, describe, expect, it, vi } from 'vitest';

import { PATCH } from './[scenarioId]/occurrences/[occurrenceId]/route';
import { DELETE } from './[scenarioId]/route';
import { POST } from './route';

const scenarioId = '459c9b17-aa43-44ae-8be5-5e784ab3dcdc';
const session = `__Host-seshat_session=${'a'.repeat(43)}`;

function request(path: string, init: RequestInit): Request {
  const headers = new Headers(init.headers);
  headers.set('Cookie', session);
  return new Request(`http://localhost:3000/api/forecast/scenarios${path}`, {
    ...init,
    headers,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('forecast scenario browser routes', () => {
  it('requires a valid creation key and forwards it only with the session', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValue(Response.json({ id: scenarioId }, { status: 201 }));
    vi.stubGlobal('fetch', upstream);
    const body = JSON.stringify({ name: 'Hipótese' });

    const refused = await POST(request('', { method: 'POST', body }));
    expect(refused.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    const accepted = await POST(
      request('', {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': scenarioId },
      }),
    );
    expect(accepted.status).toBe(201);
    const [url, init] = upstream.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/forecast/scenarios');
    expect(init.headers).toEqual({
      Cookie: session,
      'Content-Type': 'application/json',
      'Idempotency-Key': scenarioId,
    });
    expect(init.body).toBe(body);
  });

  it('routes revisions only for a scenario-scoped occurrence', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValue(Response.json({ id: scenarioId }));
    vi.stubGlobal('fetch', upstream);
    const body = JSON.stringify({ amount: '42.00', version: 2 });
    const wrong = await PATCH(request('', { method: 'PATCH', body }), {
      params: Promise.resolve({ scenarioId, occurrenceId: '..' }),
    });
    expect(wrong.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();

    const occurrenceId = 'sim.ab_c-1~2027-07-08';
    const updated = await PATCH(request('', { method: 'PATCH', body }), {
      params: Promise.resolve({ scenarioId, occurrenceId }),
    });
    expect(updated.status).toBe(200);
    const [url, init] = upstream.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/forecast/scenarios/${scenarioId}/occurrences/${occurrenceId}`,
    );
    expect(init.body).toBe(body);
  });

  it('requires exactly one deletion revision and preserves a 204 response', async () => {
    const upstream = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', upstream);
    const context = { params: Promise.resolve({ scenarioId }) };
    const method = { method: 'DELETE' };
    const repeated = await DELETE(
      request(`/${scenarioId}?version=1&version=2`, method),
      context,
    );
    expect(repeated.status).toBe(400);
    const overflow = await DELETE(
      request(`/${scenarioId}?version=2147483648`, method),
      context,
    );
    expect(overflow.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();

    const deleted = await DELETE(
      request(`/${scenarioId}?version=2`, method),
      context,
    );
    expect(deleted.status).toBe(204);
    const [url] = upstream.mock.calls[0] as [URL];
    expect(url.search).toBe('?version=2');
  });
});

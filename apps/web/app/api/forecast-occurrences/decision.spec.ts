import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DELETE as undoDiscard,
  POST as discard,
} from './[occurrenceId]/discard/route';
import {
  DELETE as undoReschedule,
  POST as reschedule,
} from './[occurrenceId]/reschedule/route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const occurrenceId = 'r.c722103a-e28a-482c-b6e9-e3320d8a44e3.1.2026-11-20';
const key = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';
const params = { params: Promise.resolve({ occurrenceId }) };
const base = `/api/forecast-occurrences/${occurrenceId}`;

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

describe('forecast occurrence decision browser proxy', () => {
  it('discards with the Idempotency-Key and never forwards the browser body', async () => {
    const saved = { id: occurrenceId, state: 'discarded' };
    const fetch = vi.fn().mockResolvedValue(Response.json(saved));
    vi.stubGlobal('fetch', fetch);

    const response = await discard(
      browserRequest(`${base}/discard`, {
        body: JSON.stringify({ accountId: 'x' }),
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
      params,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(saved);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/forecast-occurrences/${occurrenceId}/discard`,
    );
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'Idempotency-Key': key,
    });
  });

  it('accepts a discard without any body', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ id: occurrenceId }));
    vi.stubGlobal('fetch', fetch);

    const response = await discard(
      browserRequest(`${base}/discard`, {
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
      params,
    );

    expect(response.status).toBe(200);
  });

  it('reschedules forwarding the body and the Idempotency-Key', async () => {
    const body = JSON.stringify({ on: '2026-12-15' });
    const saved = {
      id: occurrenceId,
      rescheduledFrom: '2026-11-20',
      scheduledOn: '2026-12-15',
      state: 'rescheduled',
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(saved));
    vi.stubGlobal('fetch', fetch);

    const response = await reschedule(
      browserRequest(`${base}/reschedule`, {
        body,
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
      params,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(saved);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/forecast-occurrences/${occurrenceId}/reschedule`,
    );
    expect(init.body).toBe(body);
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: session,
      'Idempotency-Key': key,
    });
  });

  it('requires a UUID v4 Idempotency-Key and a JSON body', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const noKey = await discard(
      browserRequest(`${base}/discard`, { method: 'POST' }),
      params,
    );
    const notV4 = await reschedule(
      browserRequest(`${base}/reschedule`, {
        body: JSON.stringify({ on: '2026-12-15' }),
        extra: { 'idempotency-key': 'c722103a-e28a-182c-b6e9-e3320d8a44e3' },
        method: 'POST',
      }),
      params,
    );
    const notJson = await reschedule(
      browserRequest(`${base}/reschedule`, {
        body: 'on=2026-12-15',
        extra: { 'idempotency-key': key },
        method: 'POST',
      }),
      params,
    );

    expect([noKey.status, notV4.status, notJson.status]).toEqual([
      400, 400, 400,
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['discard', undoDiscard],
    ['reschedule', undoReschedule],
  ] as const)('forwards If-Match to undo the %s', async (decision, undo) => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ id: occurrenceId, state: 'projected' }),
      );
    vi.stubGlobal('fetch', fetch);

    const malformed = await undo(
      browserRequest(`${base}/${decision}`, {
        extra: { 'if-match': 'abc' },
        method: 'DELETE',
      }),
      params,
    );
    expect(malformed.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await undo(
      browserRequest(`${base}/${decision}`, {
        extra: { 'if-match': '3' },
        method: 'DELETE',
      }),
      params,
    );
    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/forecast-occurrences/${occurrenceId}/${decision}`,
    );
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ Cookie: session, 'If-Match': '3' });
  });

  it('passes through the decision codes with their status', async () => {
    for (const [code, status, error] of [
      ['FORECAST_OCCURRENCE_NOT_FOUND', 404, 'not_found'],
      ['FORECAST_OCCURRENCE_ALREADY_RESOLVED', 409, 'conflict'],
      ['FORECAST_OCCURRENCE_NOT_RECURRENCE', 422, 'unprocessable'],
      ['FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE', 422, 'unprocessable'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(envelope(code, status)));
      const response = await reschedule(
        browserRequest(`${base}/reschedule`, {
          body: JSON.stringify({ on: '2025-01-01' }),
          extra: { 'idempotency-key': key },
          method: 'POST',
        }),
        params,
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ code, error });
    }

    for (const [code, undo, decision] of [
      ['FORECAST_OCCURRENCE_NOT_DISCARDED', undoDiscard, 'discard'],
      ['FORECAST_OCCURRENCE_NOT_RESCHEDULED', undoReschedule, 'reschedule'],
    ] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(envelope(code, 404)));
      const response = await undo(
        browserRequest(`${base}/${decision}`, {
          extra: { 'if-match': '1' },
          method: 'DELETE',
        }),
        params,
      );
      await expect(response.json()).resolves.toEqual({
        code,
        error: 'not_found',
      });
    }

    for (const [status, error] of [
      [409, 'conflict'],
      [428, 'precondition_required'],
    ] as const) {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(envelope('INTERNAL', status)),
      );
      const response = await undoDiscard(
        browserRequest(`${base}/discard`, { method: 'DELETE' }),
        params,
      );
      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error });
    }
  });

  it('refuses a malformed occurrence id or a missing session', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const bad = { params: Promise.resolve({ occurrenceId: '../accounts' }) };

    const results = await Promise.all([
      discard(
        browserRequest('/api/forecast-occurrences/x/discard', {
          extra: { 'idempotency-key': key },
          method: 'POST',
        }),
        bad,
      ),
      reschedule(
        browserRequest('/api/forecast-occurrences/x/reschedule', {
          body: '{}',
          extra: { 'idempotency-key': key },
          method: 'POST',
        }),
        bad,
      ),
      undoDiscard(
        browserRequest('/api/forecast-occurrences/x/discard', {
          method: 'DELETE',
        }),
        bad,
      ),
      undoReschedule(
        browserRequest('/api/forecast-occurrences/x/reschedule', {
          method: 'DELETE',
        }),
        bad,
      ),
    ]);
    expect(results.map((item) => item.status)).toEqual([404, 404, 404, 404]);

    const anonymous = await discard(
      new Request(`http://localhost:3000${base}/discard`, {
        headers: { 'idempotency-key': key },
        method: 'POST',
      }),
      params,
    );
    expect(anonymous.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

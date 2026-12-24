import { afterEach, describe, expect, it, vi } from 'vitest';

import { MULTIPART_MAX_BYTES } from '../../../lib/forward-multipart-to-api';
import { POST as confirm } from './[batchId]/confirm/route';
import { POST as discard } from './[batchId]/discard/route';
import { GET as reversalImpact } from './[batchId]/reversal-impact/route';
import { POST as reverse } from './[batchId]/reverse/route';
import { POST as decideDuplicate } from './[batchId]/rows/[rowId]/duplicate-decision/route';
import { POST as excludeRow } from './[batchId]/rows/[rowId]/exclude/route';
import { POST as includeRow } from './[batchId]/rows/[rowId]/include/route';
import { PUT as editRow } from './[batchId]/rows/[rowId]/route';
import { GET as getBatch } from './[batchId]/route';
import { POST as inspect } from './inspect/route';
import { GET as listBatches, POST as upload } from './route';
import {
  GET as listTemplates,
  POST as createTemplate,
} from '../import-mapping-templates/route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const key = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';
const batchId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';
const accountId = 'c15a5404-7f4e-4f4b-a2d8-cb00f406d63a';
const csv = 'Quando;O que;Quanto\n05/10/2026;Mercado;-45,90\n';

function form(fields: Record<string, string> = {}): FormData {
  const value = new FormData();
  for (const [name, text] of Object.entries(fields)) value.append(name, text);
  value.append(
    'file',
    new File([csv], 'extrato.csv', { type: 'text/csv' }),
    'extrato.csv',
  );
  return value;
}

function multipart(
  url: string,
  body: FormData,
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://localhost:3000${url}`, {
    body,
    headers: { cookie: `theme=dark; ${session}`, ...headers },
    method: 'POST',
  });
}

/** A streamed body of `size` bytes with no Content-Length header. */
function streamed(url: string, size: number, contentLength?: string): Request {
  const chunk = new Uint8Array(64 * 1024).fill(97);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= size) {
        controller.close();
        return;
      }
      const next = chunk.subarray(0, Math.min(chunk.length, size - sent));
      sent += next.length;
      controller.enqueue(next);
    },
  });
  return new Request(`http://localhost:3000${url}`, {
    body,
    duplex: 'half',
    headers: {
      cookie: session,
      'content-type': 'multipart/form-data; boundary=x',
      'idempotency-key': key,
      ...(contentLength === undefined
        ? {}
        : { 'content-length': contentLength }),
    },
    method: 'POST',
  } as RequestInit);
}

function upstream(status: number, code: string): Response {
  return Response.json(
    { error: { code, correlationId: 'c-1', message: 'interno' } },
    { status },
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('import inspect proxy', () => {
  it('forwards the file with only the session cookie', async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        failureCode: null,
        format: 'csv',
        mappingApplicable: true,
        sheets: [],
        suggestedMapping: null,
      }),
    );
    vi.stubGlobal('fetch', fetch);

    const response = await inspect(multipart('/api/imports/inspect', form()));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/imports/inspect');
    expect(init.headers).toEqual({ Cookie: session });
    const sent = init.body as FormData;
    const file = sent.get('file') as File;
    expect(file.name).toBe('extrato.csv');
    expect(await file.text()).toBe(csv);
  });

  it('refuses a request without a session before calling the API', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await inspect(
      new Request('http://localhost:3000/api/imports/inspect', {
        body: form(),
        method: 'POST',
      }),
    );
    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a body that is not multipart', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await inspect(
      new Request('http://localhost:3000/api/imports/inspect', {
        body: '{}',
        headers: { cookie: session, 'content-type': 'application/json' },
        method: 'POST',
      }),
    );
    expect(response.status).toBe(415);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses unexpected or repeated fields', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const extra = await inspect(
      multipart('/api/imports/inspect', form({ accountId })),
    );
    expect(extra.status).toBe(400);
    const twice = form({ format: 'csv' });
    twice.append('format', 'csv');
    expect(
      (await inspect(multipart('/api/imports/inspect', twice))).status,
    ).toBe(400);
    const noFile = new FormData();
    noFile.append('format', 'csv');
    expect(
      (await inspect(multipart('/api/imports/inspect', noFile))).status,
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('import upload size cap', () => {
  it('refuses a declared Content-Length over the cap without reading it', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const request = streamed(
      '/api/imports',
      10,
      String(MULTIPART_MAX_BYTES + 1),
    );
    const response = await upload(request);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      code: 'IMPORT_FILE_TOO_LARGE',
      error: 'payload_too_large',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('counts the bytes actually read when Content-Length is absent', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await inspect(
      streamed('/api/imports/inspect', MULTIPART_MAX_BYTES + 1),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      code: 'IMPORT_FILE_TOO_LARGE',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a file part over 5 MiB inside an allowed body', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const body = new FormData();
    body.append(
      'file',
      new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'grande.csv'),
      'grande.csv',
    );
    const response = await inspect(multipart('/api/imports/inspect', body));
    expect(response.status).toBe(413);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('import upload proxy', () => {
  it('requires a UUID v4 Idempotency-Key and forwards it with the fields', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ id: batchId, status: 'preview' }, { status: 201 }),
      );
    vi.stubGlobal('fetch', fetch);
    const fields = {
      accountId,
      mapping: JSON.stringify({ version: 1 }),
    };

    const missing = await upload(multipart('/api/imports', form(fields)));
    expect(missing.status).toBe(400);
    const notV4 = await upload(
      multipart('/api/imports', form(fields), {
        'idempotency-key': batchId.replace('-e28a-4', '-e28a-1'),
      }),
    );
    expect(notV4.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await upload(
      multipart('/api/imports', form(fields), { 'idempotency-key': key }),
    );
    expect(response.status).toBe(201);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/imports');
    expect(init.headers).toEqual({ Cookie: session, 'Idempotency-Key': key });
    const sent = init.body as FormData;
    expect(sent.get('accountId')).toBe(accountId);
    expect(sent.get('mapping')).toBe(fields.mapping);
    expect((sent.get('file') as File).name).toBe('extrato.csv');
  });

  it('refuses a mapping field longer than 2 KiB', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await upload(
      multipart(
        '/api/imports',
        form({ accountId, mapping: 'x'.repeat(2049) }),
        {
          'idempotency-key': key,
        },
      ),
    );
    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [413, 'IMPORT_FILE_TOO_LARGE'],
    [415, 'IMPORT_UNSUPPORTED_FILE'],
    [422, 'IMPORT_TOO_MANY_ROWS'],
    [422, 'IMPORT_FORMAT_UNAVAILABLE'],
    [422, 'IMPORT_TEMPLATE_FORMAT_MISMATCH'],
    [503, 'IMPORT_READER_BUSY'],
  ])('passes the allow-listed %i %s', async (status, code) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream(status, code)));
    const response = await upload(
      multipart('/api/imports', form({ accountId }), {
        'idempotency-key': key,
      }),
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  });

  it('hides any other upstream code and message', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(upstream(400, 'IMPORT_FILE_REQUIRED'))
        .mockResolvedValueOnce(upstream(500, 'INTERNAL')),
    );
    const invalid = await upload(
      multipart('/api/imports', form({ accountId }), {
        'idempotency-key': key,
      }),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'invalid_input' });
    const failed = await upload(
      multipart('/api/imports', form({ accountId }), {
        'idempotency-key': key,
      }),
    );
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: 'unavailable' });
  });

  it('reports the API being unreachable as unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    const response = await upload(
      multipart('/api/imports', form({ accountId }), {
        'idempotency-key': key,
      }),
    );
    expect(response.status).toBe(503);
  });
});

describe('import batch and template proxies', () => {
  const params = { params: Promise.resolve({ batchId }) };

  it('forwards an allowed page query and refuses others', async () => {
    const fetch = vi.fn().mockImplementation(() => Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const ok = await getBatch(
      new Request(
        `http://localhost:3000/api/imports/${batchId}?offset=50&limit=50`,
        { headers: { cookie: session } },
      ),
      params,
    );
    expect(ok.status).toBe(200);
    const [url] = fetch.mock.calls[0] as [URL];
    expect(url.pathname).toBe(`/api/v1/imports/${batchId}`);
    expect(url.search).toBe('?offset=50&limit=50');
    for (const query of ['limit=201', 'limit=0', 'sort=amount']) {
      const refused = await getBatch(
        new Request(`http://localhost:3000/api/imports/${batchId}?${query}`, {
          headers: { cookie: session },
        }),
        params,
      );
      expect(refused.status, query).toBe(400);
    }
    const badId = await getBatch(
      new Request('http://localhost:3000/api/imports/x', {
        headers: { cookie: session },
      }),
      { params: Promise.resolve({ batchId: 'x' }) },
    );
    expect(badId.status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('discards a batch', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ id: batchId, status: 'discarded' }));
    vi.stubGlobal('fetch', fetch);
    const response = await discard(
      new Request(`http://localhost:3000/api/imports/${batchId}/discard`, {
        body: '{}',
        headers: { cookie: session },
        method: 'POST',
      }),
      params,
    );
    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/imports/${batchId}/discard`);
    expect(init.method).toBe('POST');
  });

  it('lists templates and passes only the template conflict codes', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ items: [] }))
        .mockResolvedValueOnce(upstream(409, 'IMPORT_TEMPLATE_NAME_TAKEN'))
        .mockResolvedValueOnce(upstream(422, 'IMPORT_TOO_MANY_ROWS')),
    );
    const list = await listTemplates(
      new Request('http://localhost:3000/api/import-mapping-templates', {
        headers: { cookie: session },
      }),
    );
    expect(await list.json()).toEqual({ items: [] });
    const create = (): Request =>
      new Request('http://localhost:3000/api/import-mapping-templates', {
        body: JSON.stringify({ format: 'csv', mapping: {}, name: 'Banco' }),
        headers: { cookie: session },
        method: 'POST',
      });
    const taken = await createTemplate(create());
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({
      code: 'IMPORT_TEMPLATE_NAME_TAKEN',
      error: 'conflict',
    });
    const other = await createTemplate(create());
    expect(await other.json()).toEqual({ error: 'unprocessable' });
  });
});

describe('import review and confirmation proxies (US-074)', () => {
  const rowId = '7d1f8e0a-2c4b-4e6f-9a8b-1c2d3e4f5a6b';
  const rowParams = { params: Promise.resolve({ batchId, rowId }) };
  const batchParams = { params: Promise.resolve({ batchId }) };
  const edit = {
    amount: '10.00',
    counterpartyName: null,
    description: 'Linha corrigida',
    kind: 'income',
    occurredOn: '2026-10-07',
    version: 3,
  };

  function json(
    url: string,
    method: string,
    body: unknown,
    headers: Record<string, string> = {},
  ): Request {
    return new Request(`http://localhost:3000${url}`, {
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { cookie: session, ...headers },
      method,
    });
  }

  it('forwards a row edit as PUT with only the session cookie', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ batch: {}, row: {}, summary: {} }));
    vi.stubGlobal('fetch', fetch);
    const response = await editRow(
      json(`/api/imports/${batchId}/rows/${rowId}`, 'PUT', edit),
      rowParams,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/imports/${batchId}/rows/${rowId}`);
    expect(init.method).toBe('PUT');
    expect(init.headers).toEqual({
      Cookie: session,
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual(edit);
  });

  it.each([
    ['exclude', excludeRow],
    ['include', includeRow],
  ] as const)('forwards %s with the batch version', async (action, route) => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ batch: {}, row: {}, summary: {} }));
    vi.stubGlobal('fetch', fetch);
    const response = await route(
      json(`/api/imports/${batchId}/rows/${rowId}/${action}`, 'POST', {
        version: 3,
      }),
      rowParams,
    );
    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(
      `/api/v1/imports/${batchId}/rows/${rowId}/${action}`,
    );
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"version":3}');
  });

  it('refuses bad ids, a missing session, non-JSON and oversized bodies', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const badRow = await editRow(
      json(`/api/imports/${batchId}/rows/x`, 'PUT', edit),
      { params: Promise.resolve({ batchId, rowId: 'x' }) },
    );
    expect(badRow.status).toBe(400);
    const badBatch = await excludeRow(
      json(`/api/imports/x/rows/${rowId}/exclude`, 'POST', { version: 1 }),
      { params: Promise.resolve({ batchId: 'x', rowId }) },
    );
    expect(badBatch.status).toBe(400);
    const anonymous = await includeRow(
      new Request(
        `http://localhost:3000/api/imports/${batchId}/rows/${rowId}/include`,
        { body: '{"version":1}', method: 'POST' },
      ),
      rowParams,
    );
    expect(anonymous.status).toBe(401);
    const notJson = await editRow(
      json(`/api/imports/${batchId}/rows/${rowId}`, 'PUT', 'version=1'),
      rowParams,
    );
    expect(notJson.status).toBe(400);
    const huge = await editRow(
      json(`/api/imports/${batchId}/rows/${rowId}`, 'PUT', {
        ...edit,
        description: 'x'.repeat(17_000),
      }),
      rowParams,
    );
    expect(huge.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'IMPORT_BATCH_VERSION_CONFLICT', 'conflict'],
    [422, 'IMPORT_BATCH_NOT_STAGED', 'unprocessable'],
  ])(
    'passes the review code %i %s and hides others',
    async (status, code, error) => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(upstream(status, code))
          .mockResolvedValueOnce(
            upstream(422, 'IMPORT_BATCH_HAS_INVALID_ROWS'),
          ),
      );
      const passed = await editRow(
        json(`/api/imports/${batchId}/rows/${rowId}`, 'PUT', edit),
        rowParams,
      );
      expect(passed.status).toBe(status);
      expect(await passed.json()).toEqual({ code, error });
      const hidden = await excludeRow(
        json(`/api/imports/${batchId}/rows/${rowId}/exclude`, 'POST', {
          version: 3,
        }),
        rowParams,
      );
      expect(await hidden.json()).toEqual({ error: 'unprocessable' });
    },
  );

  it('requires a UUID v4 Idempotency-Key to confirm and forwards it', async () => {
    const fetch = vi
      .fn()
      .mockImplementation(() =>
        Response.json({ batch: { id: batchId }, importedCount: 2 }),
      );
    vi.stubGlobal('fetch', fetch);
    const url = `/api/imports/${batchId}/confirm`;
    const missing = await confirm(
      json(url, 'POST', { version: 5 }),
      batchParams,
    );
    expect(missing.status).toBe(400);
    const notV4 = await confirm(
      json(
        url,
        'POST',
        { version: 5 },
        { 'idempotency-key': batchId.replace('-e28a-4', '-e28a-1') },
      ),
      batchParams,
    );
    expect(notV4.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const first = await confirm(
      json(url, 'POST', { version: 5 }, { 'idempotency-key': key }),
      batchParams,
    );
    const retry = await confirm(
      json(url, 'POST', { version: 5 }, { 'idempotency-key': key }),
      batchParams,
    );
    expect(await first.json()).toEqual(await retry.json());
    const [target, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(target.pathname).toBe(`/api/v1/imports/${batchId}/confirm`);
    expect(init.headers).toEqual({
      Cookie: session,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    });
    expect(init.body).toBe('{"version":5}');
  });

  it.each([
    [409, 'IMPORT_BATCH_VERSION_CONFLICT'],
    [422, 'IMPORT_BATCH_NOT_STAGED'],
    [422, 'IMPORT_BATCH_HAS_INVALID_ROWS'],
    [422, 'IMPORT_BATCH_NOTHING_TO_CONFIRM'],
    [422, 'IMPORT_ACCOUNT_UNAVAILABLE'],
    [422, 'IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES'],
    [409, 'IMPORT_BATCH_DUPLICATES_CHANGED'],
  ])(
    'passes the allow-listed confirmation refusal %i %s',
    async (status, code) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream(status, code)));
      const response = await confirm(
        json(
          `/api/imports/${batchId}/confirm`,
          'POST',
          { version: 5 },
          { 'idempotency-key': key },
        ),
        batchParams,
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
    },
  );

  it('hides an unlisted confirmation error and reports outages', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(upstream(409, 'IDEMPOTENCY_CONFLICT'))
        .mockRejectedValueOnce(new Error('down')),
    );
    const request = (): Request =>
      json(
        `/api/imports/${batchId}/confirm`,
        'POST',
        { version: 5 },
        { 'idempotency-key': key },
      );
    const conflict = await confirm(request(), batchParams);
    expect(await conflict.json()).toEqual({ error: 'conflict' });
    const down = await confirm(request(), batchParams);
    expect(down.status).toBe(503);
  });
});

describe('import duplicate decision proxy (US-075)', () => {
  const rowId = '7d1f8e0a-2c4b-4e6f-9a8b-1c2d3e4f5a6b';
  const rowParams = { params: Promise.resolve({ batchId, rowId }) };
  const url = `/api/imports/${batchId}/rows/${rowId}/duplicate-decision`;
  const decision = {
    decision: 'keep_both',
    reason: 'Duas compras',
    version: 3,
  };

  function post(body: unknown, withSession = true): Request {
    return new Request(`http://localhost:3000${url}`, {
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: withSession ? { cookie: `theme=dark; ${session}` } : {},
      method: 'POST',
    });
  }

  it('forwards the decision with only the session cookie and no caching', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ batch: {}, row: {}, summary: {} }));
    vi.stubGlobal('fetch', fetch);
    const response = await decideDuplicate(post(decision), rowParams);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [target, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(target.pathname).toBe(
      `/api/v1/imports/${batchId}/rows/${rowId}/duplicate-decision`,
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Cookie: session,
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body as string)).toEqual(decision);
  });

  it('refuses bad ids, a missing session, non-JSON and bodies over 16 KB', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(
      (
        await decideDuplicate(post(decision), {
          params: Promise.resolve({ batchId: 'x', rowId }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await decideDuplicate(post(decision), {
          params: Promise.resolve({ batchId, rowId: '../exclude' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (await decideDuplicate(post(decision, false), rowParams)).status,
    ).toBe(401);
    expect(
      (await decideDuplicate(post('decision=keep_both'), rowParams)).status,
    ).toBe(400);
    expect(
      (
        await decideDuplicate(
          post({ ...decision, reason: 'x'.repeat(17_000) }),
          rowParams,
        )
      ).status,
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'IMPORT_BATCH_VERSION_CONFLICT', 'conflict'],
    [422, 'IMPORT_BATCH_NOT_STAGED', 'unprocessable'],
    [422, 'IMPORT_ROW_NOT_DUPLICATE', 'unprocessable'],
  ])('passes the allow-listed code %i %s', async (status, code, error) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream(status, code)));
    const response = await decideDuplicate(post(decision), rowParams);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ code, error });
  });

  it('hides other codes, never echoes the upstream message and reports outages', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(upstream(422, 'IMPORT_BATCH_HAS_INVALID_ROWS'))
        .mockResolvedValueOnce(upstream(404, 'IMPORT_BATCH_NOT_FOUND'))
        .mockRejectedValueOnce(new Error('down')),
    );
    const hidden = await decideDuplicate(post(decision), rowParams);
    expect(await hidden.json()).toEqual({ error: 'unprocessable' });
    const missing = await decideDuplicate(post(decision), rowParams);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
    const down = await decideDuplicate(post(decision), rowParams);
    expect(down.status).toBe(503);
  });
});

describe('import reversal proxies (US-080)', () => {
  const params = { params: Promise.resolve({ batchId }) };
  const badParams = { params: Promise.resolve({ batchId: '../accounts' }) };
  const impactUrl = `http://localhost:3000/api/imports/${batchId}/reversal-impact`;

  function impactRequest(withSession = true): Request {
    return new Request(impactUrl, {
      headers: withSession ? { cookie: `theme=dark; ${session}` } : {},
    });
  }

  function reverseRequest(
    headers: Record<string, string> = { 'idempotency-key': key },
    body = '{"version":5,"confirmedCount":2}',
  ): Request {
    return new Request(`http://localhost:3000/api/imports/${batchId}/reverse`, {
      body,
      headers: { cookie: session, ...headers },
      method: 'POST',
    });
  }

  it('reads the impact with only the session cookie and no caching', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ reversible: true }));
    vi.stubGlobal('fetch', fetch);
    const response = await reversalImpact(impactRequest(), params);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/imports/${batchId}/reversal-impact`);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('requires a UUID v4 Idempotency-Key and forwards it with the version and the typed count', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ reversedCount: 2 }));
    vi.stubGlobal('fetch', fetch);
    expect((await reverse(reverseRequest({}), params)).status).toBe(400);
    expect(
      (await reverse(reverseRequest({ 'idempotency-key': 'x' }), params))
        .status,
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();

    const response = await reverse(reverseRequest(), params);
    expect(response.status).toBe(200);
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/api/v1/imports/${batchId}/reverse`);
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"version":5,"confirmedCount":2}');
    expect(init.headers).toEqual({
      Cookie: session,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    });
  });

  it('refuses a bad id, a missing session and a body that is not JSON', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect((await reversalImpact(impactRequest(), badParams)).status).toBe(400);
    expect((await reversalImpact(impactRequest(false), params)).status).toBe(
      401,
    );
    expect((await reverse(reverseRequest(), badParams)).status).toBe(400);
    expect(
      (
        await reverse(
          reverseRequest({ 'idempotency-key': key }, 'version=5'),
          params,
        )
      ).status,
    ).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'IMPORT_BATCH_VERSION_CONFLICT', 'conflict'],
    [422, 'IMPORT_BATCH_NOT_REVERSIBLE', 'unprocessable'],
    [422, 'IMPORT_BATCH_HAS_DEPENDENCIES', 'unprocessable'],
    [422, 'IMPORT_BATCH_COUNT_MISMATCH', 'unprocessable'],
  ])('passes the refusal %i %s', async (status, code, error) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(upstream(status, code)));
    const response = await reverse(reverseRequest(), params);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ code, error });
  });

  it('hides other codes and reports outages', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(upstream(409, 'IDEMPOTENCY_CONFLICT'))
        .mockResolvedValueOnce(upstream(404, 'IMPORT_BATCH_NOT_FOUND'))
        .mockRejectedValueOnce(new Error('down')),
    );
    const conflict = await reverse(reverseRequest(), params);
    expect(await conflict.json()).toEqual({ error: 'conflict' });
    const missing = await reversalImpact(impactRequest(), params);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
    expect((await reverse(reverseRequest(), params)).status).toBe(503);
  });
});

describe('import history proxy (US-080)', () => {
  const list = (query: string, withSession = true): Request =>
    new Request(`http://localhost:3000/api/imports${query}`, {
      headers: withSession ? { cookie: `theme=dark; ${session}` } : {},
    });

  it('forwards one page with only the session cookie and no caching', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ items: [], totalCount: 0 }));
    vi.stubGlobal('fetch', fetch);
    const response = await listBatches(list('?offset=10&limit=10'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/api/v1/imports');
    expect(url.search).toBe('?offset=10&limit=10');
    expect(init.headers).toEqual({ Cookie: session });
  });

  it('refuses other queries and a missing session', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const query of ['?limit=201', '?offset=-1', '?status=confirmed'])
      expect((await listBatches(list(query))).status, query).toBe(400);
    expect((await listBatches(list('', false))).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

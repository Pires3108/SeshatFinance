import {
  DeleteOwnedExportUseCase,
  ExportLimitError,
  ExportNotFoundError,
  ExportScopeUnavailableError,
  GetOwnedExportUseCase,
  IdempotencyConflictError,
  InvalidExportSelectionError,
  IssueExportDownloadLinkUseCase,
  ListOwnedExportsUseCase,
  OpenOwnedExportFileUseCase,
  RequestExportUseCase,
  ResolveAuthenticatedActorUseCase,
  type ExportView,
} from '@seshat/application';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const owner = '11111111-1111-4111-8111-111111111111';
const exportId = '22222222-2222-4222-8222-222222222222';
const idempotencyKey = '33333333-3333-4333-8333-333333333333';
const authorization = 'Bearer synthetic-token';
const signature = 'a'.repeat(43);
const linkExpiry = '1798027260000';
const signed = `/${exportId}/file?expires=${linkExpiry}&signature=${signature}`;
const body = {
  format: 'csv',
  sets: ['transactions'],
  timeZone: 'America/Sao_Paulo',
};
const view: ExportView = {
  completedAt: null,
  expiresAt: null,
  failureCode: null,
  format: 'csv',
  id: exportId,
  recordsTotal: null,
  recordsWritten: 0,
  requestedAt: '2026-12-22T12:00:00.000Z',
  selection: body,
  sizeBytes: null,
  status: 'queued',
};

describe('US-085 export endpoints', () => {
  let application: NestFastifyApplication;
  const request = vi.fn<RequestExportUseCase['execute']>();
  const list = vi.fn<ListOwnedExportsUseCase['execute']>();
  const get = vi.fn<GetOwnedExportUseCase['execute']>();
  const issue = vi.fn<IssueExportDownloadLinkUseCase['execute']>();
  const open = vi.fn<OpenOwnedExportFileUseCase['execute']>();
  const remove = vi.fn<DeleteOwnedExportUseCase['execute']>();
  const authenticate = vi.fn<ResolveAuthenticatedActorUseCase['execute']>();

  beforeAll(async (): Promise<void> => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue({ execute: authenticate })
      .overrideProvider(RequestExportUseCase)
      .useValue({ execute: request })
      .overrideProvider(ListOwnedExportsUseCase)
      .useValue({ execute: list })
      .overrideProvider(GetOwnedExportUseCase)
      .useValue({ execute: get })
      .overrideProvider(IssueExportDownloadLinkUseCase)
      .useValue({ execute: issue })
      .overrideProvider(OpenOwnedExportFileUseCase)
      .useValue({ execute: open })
      .overrideProvider(DeleteOwnedExportUseCase)
      .useValue({ execute: remove })
      .compile();
    application = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
  });

  afterAll(async (): Promise<void> => {
    await application.close();
  });

  beforeEach((): void => {
    vi.stubEnv('EXPORTS_ENABLED', 'true');
    vi.stubEnv(
      'EXPORT_FILE_KEYS',
      `k1:${Buffer.alloc(32, 7).toString('base64url')}`,
    );
    authenticate.mockResolvedValue({ id: owner });
    request.mockResolvedValue(view);
    list.mockResolvedValue([view]);
    get.mockResolvedValue(view);
  });

  afterEach((): void => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  type Answer = Readonly<{
    statusCode: number;
    body: string;
    headers: Readonly<Record<string, unknown>>;
  }>;

  const post = (
    payload: object = body,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Answer> =>
    application.inject({
      headers: {
        authorization,
        'idempotency-key': idempotencyKey,
        ...headers,
      },
      method: 'POST',
      payload,
      url: '/api/v1/exports',
    });

  const read = (path = '', withSession = true): Promise<Answer> =>
    application.inject({
      headers: withSession ? { authorization } : {},
      method: 'GET',
      url: `/api/v1/exports${path}`,
    });

  const link = (withSession = true, id = exportId): Promise<Answer> =>
    application.inject({
      headers: withSession ? { authorization } : {},
      method: 'POST',
      url: `/api/v1/exports/${id}/download-link`,
    });

  const erase = (withSession = true, id = exportId): Promise<Answer> =>
    application.inject({
      headers: withSession ? { authorization } : {},
      method: 'DELETE',
      url: `/api/v1/exports/${id}`,
    });

  const errorOf = (answer: Answer): string =>
    (JSON.parse(answer.body) as { error: { code: string } }).error.code;

  it('reaches nothing while the feature is off', async () => {
    vi.stubEnv('EXPORTS_ENABLED', undefined);
    const answers = [
      await post(),
      await read(),
      await read(`/${exportId}`),
      await read(signed),
      await link(),
      await erase(),
      await read('', false),
    ];
    for (const answer of answers) {
      expect(answer.statusCode).toBe(404);
      expect(errorOf(answer)).toBe('NOT_FOUND');
    }
    for (const reached of [
      authenticate,
      request,
      list,
      get,
      issue,
      open,
      remove,
    ])
      expect(reached).not.toHaveBeenCalled();
  });

  it('stays closed when it is on without a key', async () => {
    vi.stubEnv('EXPORT_FILE_KEYS', '');
    expect((await post()).statusCode).toBe(503);
    expect((await link()).statusCode).toBe(503);
    expect((await read(signed)).statusCode).toBe(503);
    expect(request).not.toHaveBeenCalled();
  });

  it('requires a session on every route', async () => {
    for (const path of ['', `/${exportId}`, signed])
      expect((await read(path, false)).statusCode).toBe(401);
    expect((await link(false)).statusCode).toBe(401);
    expect((await erase(false)).statusCode).toBe(401);
    expect((await post(body, { authorization: '' })).statusCode).toBe(401);
  });

  it('accepts a typed request for the authenticated holder', async () => {
    const answer = await post({ ...body, from: '2026-01-01' });
    expect(answer.statusCode).toBe(202);
    expect(JSON.parse(answer.body)).toEqual(view);
    expect(answer.headers['cache-control']).toBe('private, no-store');
    expect(request).toHaveBeenCalledWith({
      format: 'csv',
      idempotencyKey,
      ownerId: owner,
      selection: {
        from: '2026-01-01',
        sets: ['transactions'],
        timeZone: 'America/Sao_Paulo',
      },
    });
  });

  it.each([
    ['an unknown set', { ...body, sets: ['user_sessions'] }],
    ['no set', { ...body, sets: [] }],
    ['an unknown format', { ...body, format: 'pdf' }],
    ['an invalid date', { ...body, from: '2026-02-30' }],
    ['an invalid id', { ...body, accountIds: ['1'] }],
    ['an owner', { ...body, ownerId: owner }],
  ])('refuses %s', async (_case, payload) => {
    expect((await post(payload)).statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it('requires a valid idempotency key', async () => {
    expect((await post(body, { 'idempotency-key': 'x' })).statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [new ExportLimitError('active'), 409, 'EXPORT_ALREADY_ACTIVE'],
    [new ExportLimitError('files'), 409, 'EXPORT_FILE_LIMIT'],
    [new ExportLimitError('system'), 429, 'EXPORT_QUEUE_FULL'],
    [new ExportScopeUnavailableError(), 422, 'EXPORT_SCOPE_UNAVAILABLE'],
    [new InvalidExportSelectionError('x'), 400, 'INVALID_REQUEST'],
    [new IdempotencyConflictError(), 409, 'CONFLICT'],
  ])('answers %s with %i', async (error, status, code) => {
    request.mockRejectedValue(error);
    const answer = await post();
    expect(answer.statusCode).toBe(status);
    expect(errorOf(answer)).toBe(code);
  });

  it('issues a short link for the authenticated holder', async () => {
    issue.mockResolvedValue({
      expiresAt: new Date(Number(linkExpiry)),
      signature,
    });
    const answer = await link();
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['cache-control']).toBe('private, no-store');
    expect(JSON.parse(answer.body)).toEqual({
      expiresAt: new Date(Number(linkExpiry)).toISOString(),
      url: `/api/v1/exports${signed}`,
    });
    expect(issue).toHaveBeenCalledWith({ exportId, ownerId: owner });
  });

  it('deletes an export of the authenticated holder', async () => {
    const answer = await erase();
    expect(answer.statusCode).toBe(204);
    expect(answer.body).toBe('');
    expect(answer.headers['cache-control']).toBe('private, no-store');
    expect(remove).toHaveBeenCalledWith({ exportId, ownerId: owner });
  });

  it('opens no file without a well-formed link', async () => {
    for (const query of [
      '',
      '?expires=1&signature=x',
      `?expires=${linkExpiry}`,
      `?signature=${signature}`,
      `?expires=${linkExpiry}&signature=${signature}&signature=${signature}`,
    ]) {
      const answer = await read(`/${exportId}/file${query}`);
      expect(answer.statusCode).toBe(404);
      expect(errorOf(answer)).toBe('NOT_FOUND');
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('streams a private attachment with a safe name', async () => {
    const parts = [Buffer.from('first,'), Buffer.from('second')];
    open.mockResolvedValue({
      // eslint-disable-next-line @typescript-eslint/require-await -- in memory
      content: (async function* (): AsyncGenerator<Uint8Array> {
        yield* parts;
      })(),
      contentType: 'application/zip',
      fileName: 'seshat-exportacao-2026-12-22.zip',
      sizeBytes: 12,
    });
    const answer = await read(signed);
    expect(answer.statusCode).toBe(200);
    expect(answer.body).toBe('first,second');
    expect(answer.headers).toMatchObject({
      'cache-control': 'private, no-store',
      'content-disposition':
        'attachment; filename="seshat-exportacao-2026-12-22.zip"',
      'content-length': '12',
      'content-type': 'application/zip',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    expect(open).toHaveBeenCalledWith({
      exportId,
      link: { expiresAt: new Date(Number(linkExpiry)), signature },
      ownerId: owner,
    });
  });

  it('gives one answer for whatever cannot be read', async () => {
    open.mockRejectedValue(new ExportNotFoundError());
    get.mockRejectedValue(new ExportNotFoundError());
    issue.mockRejectedValue(new ExportNotFoundError());
    remove.mockRejectedValue(new ExportNotFoundError());
    for (const path of [
      `/${exportId}`,
      signed,
      '/not-an-id',
      signed.replace(exportId, 'not-an-id'),
    ]) {
      const answer = await read(path);
      expect(answer.statusCode).toBe(404);
      expect(errorOf(answer)).toBe('NOT_FOUND');
      expect(answer.body).not.toContain(exportId);
    }
    expect((await link()).statusCode).toBe(404);
    expect((await link(true, 'not-an-id')).statusCode).toBe(404);
    for (const id of [exportId, 'not-an-id']) {
      const answer = await erase(true, id);
      expect(answer.statusCode).toBe(404);
      expect(errorOf(answer)).toBe('NOT_FOUND');
    }
  });
});

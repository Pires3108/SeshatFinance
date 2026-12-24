import {
  CountUnreadNotificationsUseCase,
  GetNotificationPreferencesUseCase,
  InvalidNotificationCursorError,
  ListNotificationsUseCase,
  MarkNotificationReadUseCase,
  NotificationNotFoundError,
  NotificationPreferencesVersionConflictError,
  OpenNotificationTargetUseCase,
  ResolveAuthenticatedActorUseCase,
  UpdateNotificationPreferencesUseCase,
} from '@seshat/application';
import {
  CivilDate,
  defaultNotificationPreferences,
  type Notification,
} from '@seshat/domain';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const actorId = 'actor-b';
const id = '018f2f6e-7c1a-4b3e-9f00-000000000001';
const accountId = '018f2f6e-7c1a-4b3e-9f00-000000000002';
const auth = { authorization: 'Bearer actor-b-token' };
const { enabled } = defaultNotificationPreferences;
const notification: Notification = {
  createdAt: new Date('2026-12-22T12:00:00.000Z'),
  id,
  ownerId: actorId,
  readAt: null,
  referenceDate: CivilDate.parse('2026-12-22'),
  source: { accountId, kind: 'account' },
  trigger: 'balance_negative',
  type: 'negative_balance',
};
const body = {
  createdAt: '2026-12-22T12:00:00.000Z',
  id,
  readAt: null,
  referenceDate: '2026-12-22',
  trigger: 'balance_negative',
  type: 'negative_balance',
};

describe('Notification HTTP contract (US-086)', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockResolvedValue({ id: actorId }),
  };
  const list = { execute: vi.fn<ListNotificationsUseCase['execute']>() };
  const count = {
    execute: vi.fn<CountUnreadNotificationsUseCase['execute']>(),
  };
  const read = { execute: vi.fn<MarkNotificationReadUseCase['execute']>() };
  const open = { execute: vi.fn<OpenNotificationTargetUseCase['execute']>() };
  const get = {
    execute: vi.fn<GetNotificationPreferencesUseCase['execute']>(),
  };
  const update = {
    execute: vi.fn<UpdateNotificationPreferencesUseCase['execute']>(),
  };

  beforeAll(async (): Promise<void> => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(ListNotificationsUseCase)
      .useValue(list)
      .overrideProvider(CountUnreadNotificationsUseCase)
      .useValue(count)
      .overrideProvider(MarkNotificationReadUseCase)
      .useValue(read)
      .overrideProvider(OpenNotificationTargetUseCase)
      .useValue(open)
      .overrideProvider(GetNotificationPreferencesUseCase)
      .useValue(get)
      .overrideProvider(UpdateNotificationPreferencesUseCase)
      .useValue(update)
      .compile();
    application = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
  });

  afterAll(async (): Promise<void> => {
    await application.close();
  });

  beforeEach((): void => {
    list.execute
      .mockReset()
      .mockResolvedValue({ items: [notification], nextCursor: 'next' });
    count.execute.mockReset().mockResolvedValue(3);
    read.execute.mockReset().mockResolvedValue({
      ...notification,
      readAt: new Date('2026-12-22T13:00:00.000Z'),
    });
    open.execute.mockReset();
    get.execute.mockReset().mockResolvedValue(defaultNotificationPreferences);
    update.execute.mockReset().mockResolvedValue({
      enabled: { ...enabled, goal: false },
      version: 2,
    });
  });

  it.each([
    ['GET', '/notifications'],
    ['GET', '/notifications/unread-count'],
    ['POST', `/notifications/${id}/read`],
    ['GET', `/notifications/${id}/target`],
    ['GET', '/notification-preferences'],
    ['PUT', '/notification-preferences'],
  ] as const)('requires authentication on %s %s', async (method, path) => {
    const response = await application.inject({
      method,
      url: `/api/v1${path}`,
    });
    expect(response.statusCode).toBe(401);
  });

  it('lists codes and dates without the source of the notification', async () => {
    const response = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/notifications?unread=true&limit=5&cursor=abc',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [body], nextCursor: 'next' });
    expect(list.execute).toHaveBeenCalledWith({
      actorId,
      cursor: 'abc',
      limit: 5,
      unreadOnly: true,
    });
  });

  it('refuses an unknown filter, limit or cursor', async () => {
    for (const query of ['unread=1', 'limit=101', 'limit=0', 'ownerId=x']) {
      const response = await application.inject({
        headers: auth,
        method: 'GET',
        url: `/api/v1/notifications?${query}`,
      });
      expect(response.statusCode).toBe(400);
    }
    expect(list.execute).not.toHaveBeenCalled();
    list.execute.mockRejectedValue(new InvalidNotificationCursorError());
    const response = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/notifications?cursor=x',
    });
    expect(response.statusCode).toBe(400);
  });

  it('counts the unread ones and marks one as read', async () => {
    const unread = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/notifications/unread-count',
    });
    expect(unread.json()).toEqual({ unread: 3 });
    const response = await application.inject({
      headers: auth,
      method: 'POST',
      url: `/api/v1/notifications/${id}/read`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...body,
      readAt: '2026-12-22T13:00:00.000Z',
    });
    expect(read.execute).toHaveBeenCalledWith({ actorId, notificationId: id });
  });

  it('returns the link identifiers or only that it is unavailable', async () => {
    const target = {
      status: 'available',
      target: { accountId, kind: 'account' },
    } as const;
    open.execute.mockResolvedValueOnce(target);
    open.execute.mockResolvedValueOnce({ status: 'unavailable' });
    const url = `/api/v1/notifications/${id}/target`;
    const available = await application.inject({
      headers: auth,
      method: 'GET',
      url,
    });
    expect(available.json()).toEqual(target);
    const unavailable = await application.inject({
      headers: auth,
      method: 'GET',
      url,
    });
    expect(unavailable.statusCode).toBe(200);
    expect(unavailable.json()).toEqual({ status: 'unavailable' });
  });

  it("answers 404 for another user's notification and 400 for a bad id", async () => {
    read.execute.mockRejectedValue(new NotificationNotFoundError());
    open.execute.mockRejectedValue(new NotificationNotFoundError());
    for (const [method, action] of [
      ['POST', 'read'],
      ['GET', 'target'],
    ] as const) {
      const missing = await application.inject({
        headers: auth,
        method,
        url: `/api/v1/notifications/${id}/${action}`,
      });
      expect(missing.statusCode).toBe(404);
      const invalid = await application.inject({
        headers: auth,
        method,
        url: `/api/v1/notifications/x/${action}`,
      });
      expect(invalid.statusCode).toBe(400);
    }
  });

  it('reads the preferences with security always on', async () => {
    const response = await application.inject({
      headers: auth,
      method: 'GET',
      url: '/api/v1/notification-preferences',
    });
    expect(response.json()).toEqual({
      security: true,
      types: enabled,
      version: 1,
    });
  });

  it('updates the preferences with the current version', async () => {
    const types = { ...enabled, goal: false };
    const put = (
      payload: object,
      ifMatch?: string,
    ): ReturnType<NestFastifyApplication['inject']> =>
      application.inject({
        headers:
          ifMatch === undefined ? auth : { ...auth, 'if-match': ifMatch },
        method: 'PUT',
        payload,
        url: '/api/v1/notification-preferences',
      });

    expect((await put({ types })).statusCode).toBe(428);
    expect((await put({ types }, 'abc')).statusCode).toBe(400);
    expect((await put({ types: { goal: false } }, '"1"')).statusCode).toBe(400);
    expect((await put({ security: false, types }, '"1"')).statusCode).toBe(400);
    expect(update.execute).not.toHaveBeenCalled();

    const saved = await put({ types }, '"1"');
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ security: true, types, version: 2 });
    expect(update.execute).toHaveBeenCalledWith({
      actorId,
      enabled: types,
      expectedVersion: 1,
    });

    update.execute.mockRejectedValue(
      new NotificationPreferencesVersionConflictError(),
    );
    expect((await put({ types }, '"1"')).statusCode).toBe(409);
  });
});

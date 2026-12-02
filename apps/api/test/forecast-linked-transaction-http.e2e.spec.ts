import {
  ChangeOwnedTransactionLifecycleUseCase,
  EliminateOwnedTrashItemUseCase,
  ResolveAuthenticatedActorUseCase,
  SetOwnedTransactionClassificationUseCase,
  SetOwnedTransactionTagsUseCase,
  TransactionRequiresForecastOccurrenceMutationError,
  UpdateOwnedTransactionUseCase,
} from '@seshat/application';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const transactionId = '2f6b0d3e-6a40-4a4f-9b5d-6f3e3f2a1b0c';
const base = `/api/v1/transactions/${transactionId}`;

/**
 * A transaction recorded from a forecast changes only through its
 * occurrence (US-062, ADR-045): every direct route answers 409, and the
 * use cases are the ones that look the link up (M2).
 */
describe('Transactions declared from a forecast (HTTP, US-062)', () => {
  let application: NestFastifyApplication;
  const linked = (): Promise<never> =>
    Promise.reject(
      new TransactionRequiresForecastOccurrenceMutationError('resolution-id'),
    );
  const update = { execute: vi.fn(linked) };
  const lifecycle = { execute: vi.fn(linked) };
  const classification = { execute: vi.fn(linked) };
  const tags = { execute: vi.fn(linked) };
  const elimination = { execute: vi.fn(linked) };

  beforeEach(async (): Promise<void> => {
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue({ execute: () => Promise.resolve({ id: 'actor-id' }) })
      .overrideProvider(UpdateOwnedTransactionUseCase)
      .useValue(update)
      .overrideProvider(ChangeOwnedTransactionLifecycleUseCase)
      .useValue(lifecycle)
      .overrideProvider(SetOwnedTransactionClassificationUseCase)
      .useValue(classification)
      .overrideProvider(SetOwnedTransactionTagsUseCase)
      .useValue(tags)
      .overrideProvider(EliminateOwnedTrashItemUseCase)
      .useValue(elimination)
      .compile();
    application = testingModule.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
  });

  afterEach(async (): Promise<void> => {
    await application.close();
  });

  it.each([
    [
      'PATCH',
      base,
      {
        amount: '55.00',
        description: 'Academia',
        kind: 'expense',
        observations: null,
        occurredAt: '2026-12-01T12:00:00.000Z',
      },
      update,
    ],
    ['PATCH', `${base}/lifecycle`, { action: 'archive' }, lifecycle],
    ['PATCH', `${base}/lifecycle`, { action: 'move-to-trash' }, lifecycle],
    ['PATCH', `${base}/lifecycle`, { action: 'restore-from-trash' }, lifecycle],
    [
      'PUT',
      `${base}/classification`,
      { categoryId: null, costCenterId: null, subcategoryId: null },
      classification,
    ],
    ['PUT', `${base}/tags`, { tagIds: [] }, tags],
    [
      'POST',
      `${base}/elimination`,
      { confirmation: transactionId },
      elimination,
    ],
  ] as const)('%s %s answers 409', async (method, url, payload, useCase) => {
    useCase.execute.mockClear();
    const response = await application.inject({
      headers: { authorization: 'Bearer token' },
      method,
      payload,
      url,
    });
    expect(response.statusCode).toBe(409);
    expect(useCase.execute).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(response.json())).not.toContain('resolution-id');
  });
});

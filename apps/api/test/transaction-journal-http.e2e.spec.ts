import {
  ResolveAuthenticatedActorUseCase,
  type JournalEntry,
  type TransactionJournalQuery,
  type TransactionJournalRead,
} from '@seshat/application';
import { Currency, Money, Transaction } from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { LazyTransactionJournalReader } from '../src/transactions/lazy-transaction-journal-reader.js';

const actorId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ownAccount = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const foreignAccount = '9d3d8b65-84ff-4ab4-81fb-2a145cf33cb0';
const brl = Currency.create('BRL', 2);

function entry(id: string, kind: 'income' | 'expense'): JournalEntry {
  return {
    accountTrashed: false,
    cardSettlement: false,
    civilDate: '2026-11-10',
    occurredAtKey: '2026-11-10T15:00:00.000000Z',
    subscription: true,
    timeZone: 'America/Sao_Paulo',
    transaction: Transaction.create({
      accountId: ownAccount,
      amount: Money.fromDecimal('39.90', brl),
      createdAt: new Date('2026-11-10T15:00:00Z'),
      description: 'Streaming',
      id,
      kind,
      occurredAt: new Date('2026-11-10T15:00:00Z'),
      ownerId: actorId,
    }),
  };
}

/**
 * US-069 HTTP boundary: the actor comes only from the bearer token, every
 * query parameter is validated before the use case, and ids of another
 * holder produce the same empty answer as unknown ids (ADR-049).
 */
describe('Transaction journal HTTP boundary', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockResolvedValue({ id: actorId }),
  };
  // An owner-scoped fake: only the actor's account has entries.
  const readJournal = vi.fn(
    (query: TransactionJournalQuery): Promise<TransactionJournalRead> => {
      const owned =
        query.ownerId === actorId &&
        (query.filters.accountIds === undefined ||
          query.filters.accountIds.includes(ownAccount));
      if (!owned) return Promise.resolve({ entries: [], totals: [] });
      const entries = [
        entry('11111111-1111-4111-8111-111111111111', 'expense'),
        entry('22222222-2222-4222-8222-222222222222', 'income'),
      ].slice(0, query.limit);
      const inflow = Money.fromDecimal('39.90', brl);
      const outflow = Money.fromDecimal('39.90', brl);
      return Promise.resolve({
        entries,
        totals: [{ count: 2, inflow, net: inflow.subtract(outflow), outflow }],
      });
    },
  );

  beforeEach(async (): Promise<void> => {
    resolveActor.execute.mockClear();
    readJournal.mockClear();
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(LazyTransactionJournalReader)
      .useValue({ readJournal })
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

  function get(
    query: string,
    authorized = true,
  ): ReturnType<NestFastifyApplication['inject']> {
    return application.inject({
      headers: authorized ? { authorization: 'Bearer actor-token' } : {},
      method: 'GET',
      url: `/api/v1/transactions/journal?${query}`,
    });
  }

  it('requires a bearer token', async () => {
    const response = await get('from=2026-11-01&to=2026-12-01', false);
    expect(response.statusCode).toBe(401);
    expect(readJournal).not.toHaveBeenCalled();
  });

  it('combines repeated ids and flags under the bearer actor and returns totals with a cursor', async () => {
    const response = await get(
      [
        'from=2026-11-01',
        'to=2026-12-01',
        `accountId=${ownAccount}`,
        `accountId=${foreignAccount}`,
        `categoryId=${ownAccount}`,
        'kind=expense',
        'subscription=true',
        'debt=false',
        'sort=amount',
        'direction=desc',
        'limit=1',
      ].join('&'),
    );

    expect(response.statusCode).toBe(200);
    const query = readJournal.mock.calls[0]?.[0];
    expect(query).toMatchObject({
      direction: 'desc',
      limit: 2,
      ownerId: actorId,
      sort: 'amount',
    });
    expect(query?.filters).toMatchObject({
      accountIds: [ownAccount, foreignAccount].sort(),
      categoryIds: [ownAccount],
      debt: false,
      kind: 'expense',
      subscription: true,
    });
    const body = response.json<{
      items: Record<string, unknown>[];
      nextCursor: string | null;
      totals: unknown[];
    }>();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      amount: '39.90',
      civilDate: '2026-11-10',
      currencyCode: 'BRL',
      subscription: true,
      timeZone: 'America/Sao_Paulo',
    });
    expect(body.items[0]).not.toHaveProperty('ownerId');
    expect(body.nextCursor).toBe(
      'amount~desc~BRL~2~-3990~11111111-1111-4111-8111-111111111111',
    );
    expect(body.totals).toEqual([
      {
        count: 2,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        inflow: '39.90',
        net: '0.00',
        outflow: '39.90',
      },
    ]);
  });

  it('answers ids of another holder like unknown ids: empty page and totals', async () => {
    const response = await get(
      `from=2026-11-01&to=2026-12-01&accountId=${foreignAccount}`,
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      items: [],
      nextCursor: null,
      totals: [],
    });
  });

  it.each([
    ['a missing period', 'from=2026-11-01'],
    ['an empty period', 'from=2026-12-01&to=2026-12-01'],
    ['an instant instead of a date', 'from=2026-11-01T00:00:00Z&to=2026-12-01'],
    ['an invalid id', 'from=2026-11-01&to=2026-12-01&accountId=x'],
    ['a page above 200', 'from=2026-11-01&to=2026-12-01&limit=201'],
    ['a page of zero', 'from=2026-11-01&to=2026-12-01&limit=0'],
    ['a non-boolean flag', 'from=2026-11-01&to=2026-12-01&debt=yes'],
    ['an unknown sort', 'from=2026-11-01&to=2026-12-01&sort=description'],
    [
      'an owner chosen by the client',
      `from=2026-11-01&to=2026-12-01&ownerId=${actorId}`,
    ],
    ['a forged cursor', 'from=2026-11-01&to=2026-12-01&cursor=date~asc~x~y'],
    [
      'a cursor of another ordering',
      'from=2026-11-01&to=2026-12-01&sort=amount&cursor=date~asc~2026-11-10T15:00:00.000000Z~11111111-1111-4111-8111-111111111111',
    ],
  ])('refuses %s before reading', async (_label, query) => {
    const response = await get(query);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(readJournal).not.toHaveBeenCalled();
  });
});

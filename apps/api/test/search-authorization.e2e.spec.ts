import {
  ResolveAuthenticatedActorUseCase,
  SEARCH_RATE_LIMIT,
  type OwnedRecordSearchOptions,
  type OwnedRecordSearchReader,
  type OwnedRecordSummary,
  type SearchRateLimiter,
  type SearchRecordType,
} from '@seshat/application';
import { foldSearchText } from '@seshat/domain';
import { Test } from '@nestjs/testing';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { PrivacySafeLogger } from '../src/platform/privacy-safe-logger.js';
import {
  LazySearchRateLimiter,
  OwnedRecordSearchReaders,
} from '../src/search/lazy-owned-record-search.js';

const ownerA = 'owner-a';
const ownerB = 'owner-b';
const authA = { authorization: 'Bearer owner-a-token' };
const authB = { authorization: 'Bearer owner-b-token' };
const goalId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a01';
const accountId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a02';
const otherAccountId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a03';
const trashedTransactionId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a04';
const transactionOfTrashedAccountId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a05';
const trashedCounterpartyId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a06';
const trashedAccountId = '0b7f1d0e-3f6a-4a39-9d2c-0d6b2e1f0a07';

type Stored = Readonly<{ ownerId: string; summary: OwnedRecordSummary }>;

function stored(
  ownerId: string,
  type: SearchRecordType,
  id: string,
  title: string,
  extra: Partial<OwnedRecordSummary> = {},
): Stored {
  return {
    ownerId,
    summary: {
      accountId: null,
      id,
      inTrash: false,
      lifecycle: 'active',
      matchKind: 'substring',
      subtitle: null,
      title,
      type,
      ...extra,
    },
  };
}

function otherTransactionId(index: number): string {
  return `1b7f1d0e-3f6a-4a39-9d2c-${index.toString(16).padStart(12, '0')}`;
}

const records: readonly Stored[] = [
  stored(ownerA, 'goal', goalId, 'Viagem ao Japão'),
  stored(ownerA, 'account', accountId, 'Conta Japão', {
    subtitle: 'Banco Exemplo',
  }),
  stored(ownerA, 'transaction', trashedTransactionId, 'Aluguel apagado', {
    accountId,
    inTrash: true,
    lifecycle: 'trashed',
  }),
  stored(
    ownerA,
    'transaction',
    transactionOfTrashedAccountId,
    'Aluguel da conta velha',
    { accountId: trashedAccountId, lifecycle: 'trashed' },
  ),
  stored(ownerA, 'counterparty', trashedCounterpartyId, 'Aluguel Ltda', {
    inTrash: true,
    lifecycle: 'trashed',
  }),
  ...Array.from({ length: 25 }, (_, index) =>
    stored(ownerB, 'transaction', otherTransactionId(index), 'Japão', {
      accountId: otherAccountId,
    }),
  ),
];

/** Owner-scoped in-memory reader honoring the port contract. */
function reader(type: SearchRecordType): OwnedRecordSearchReader {
  return {
    search: (
      ownerId: string,
      folded: string,
      options: OwnedRecordSearchOptions,
    ): Promise<readonly OwnedRecordSummary[]> => {
      const rows = records
        .filter(
          (record) =>
            record.ownerId === ownerId &&
            record.summary.type === type &&
            (options.includeTrash || record.summary.lifecycle !== 'trashed'),
        )
        .flatMap((record): OwnedRecordSummary[] => {
          const text = foldSearchText(record.summary.title);
          const at = text.indexOf(folded);
          if (at < 0) return [];
          const matchKind =
            text === folded ? 'exact' : at === 0 ? 'prefix' : 'substring';
          return [{ ...record.summary, matchKind }];
        })
        .filter((row) => {
          const after = options.after;
          if (after === null) return true;
          const rank = ['exact', 'prefix', 'substring'].indexOf(row.matchKind);
          if (after.id === null) return rank >= after.rank;
          return (
            rank > after.rank || (rank === after.rank && row.id > after.id)
          );
        })
        .sort((left, right) =>
          left.matchKind === right.matchKind
            ? left.id.localeCompare(right.id)
            : ['exact', 'prefix', 'substring'].indexOf(left.matchKind) -
              ['exact', 'prefix', 'substring'].indexOf(right.matchKind),
        )
        .slice(0, options.limit);
      return Promise.resolve(rows);
    },
    type,
  };
}

describe('Global search HTTP authorization (US-068, INV-036)', () => {
  let application: NestFastifyApplication;
  const resolveActor = {
    execute: vi
      .fn<ResolveAuthenticatedActorUseCase['execute']>()
      .mockImplementation((token: string) =>
        token === 'owner-a-token' || token === 'owner-b-token'
          ? Promise.resolve({
              id: token === 'owner-a-token' ? ownerA : ownerB,
            })
          : Promise.reject(new Error('Unknown token.')),
      ),
  };
  const counts = new Map<string, number>();
  const limiter: SearchRateLimiter = {
    allowAndRecord: (ownerId: string): Promise<boolean> => {
      const count = (counts.get(ownerId) ?? 0) + 1;
      counts.set(ownerId, count);
      return Promise.resolve(count <= SEARCH_RATE_LIMIT);
    },
  };
  const searchReaders = {
    all: (
      ['account', 'transaction', 'counterparty', 'goal', 'investment'] as const
    ).map(reader),
  };

  beforeEach(async (): Promise<void> => {
    counts.clear();
    const testingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue(resolveActor)
      .overrideProvider(OwnedRecordSearchReaders)
      .useValue(searchReaders)
      .overrideProvider(LazySearchRateLimiter)
      .useValue(limiter)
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

  function post(
    payload: unknown,
    headers: Record<string, string> = authA,
  ): ReturnType<NestFastifyApplication['inject']> {
    return application.inject({
      headers,
      method: 'POST',
      payload: payload as Record<string, unknown>,
      url: '/api/v1/search',
    });
  }

  it('finds own records by partial name with type and route', async () => {
    const response = await post({ term: '  japao ' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        {
          id: accountId,
          lifecycle: 'active',
          matchKind: 'substring',
          route: `/contas/${accountId}`,
          subtitle: 'Banco Exemplo',
          title: 'Conta Japão',
          type: 'account',
        },
        {
          id: goalId,
          lifecycle: 'active',
          matchKind: 'substring',
          route: `/metas#${goalId}`,
          subtitle: null,
          title: 'Viagem ao Japão',
          type: 'goal',
        },
      ],
      nextCursor: null,
    });
  });

  it("never reveals another owner's records by items or cursor", async () => {
    const mine = await post({ term: 'Japão' });
    const body = mine.json<{
      items: { id: string }[];
      nextCursor: string | null;
    }>();
    expect(body.items.map((item) => item.id)).toEqual([accountId, goalId]);
    expect(body.nextCursor).toBeNull();

    const theirs = await post({ term: 'japao' }, authB);
    const page = theirs.json<{
      items: { id: string; route: string }[];
      nextCursor: string | null;
    }>();
    expect(page.items).toHaveLength(20);
    expect(page.items[0]?.route).toBe(
      `/contas/${otherAccountId}/movimentacoes#${otherTransactionId(0)}`,
    );
    expect(page.items.some((item) => item.id === goalId)).toBe(false);
    expect(page.nextCursor).not.toBeNull();

    // Another owner's cursor is only a position: it continues the caller's
    // own results (after exact/transaction come the own substring matches).
    const replay = await post({ cursor: page.nextCursor, term: 'japao' });
    expect(replay.statusCode).toBe(200);
    expect(
      replay.json<{ items: { id: string }[] }>().items.map((item) => item.id),
    ).toEqual([accountId, goalId]);
  });

  it('opens the trash view for records in the trash, only with the trash', async () => {
    const ordinary = await post({ term: 'aluguel' });
    expect(ordinary.json()).toEqual({ items: [], nextCursor: null });

    const response = await post({ includeTrash: true, term: 'aluguel' });
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json<{ items: { id: string; lifecycle: string; route: string }[] }>()
        .items.map(({ id, lifecycle, route }) => ({ id, lifecycle, route })),
    ).toEqual([
      {
        id: trashedTransactionId,
        lifecycle: 'trashed',
        route: `/contas/${accountId}/movimentacoes?lifecycle=trashed#${trashedTransactionId}`,
      },
      {
        // Labeled trashed by its account, but not in the journal's trash.
        id: transactionOfTrashedAccountId,
        lifecycle: 'trashed',
        route: `/contas/${trashedAccountId}/movimentacoes#${transactionOfTrashedAccountId}`,
      },
      {
        id: trashedCounterpartyId,
        lifecycle: 'trashed',
        route: `/entidades?lifecycle=trashed#${trashedCounterpartyId}`,
      },
    ]);
  });

  it('returns an empty result when nothing matches', async () => {
    const response = await post({ term: 'inexistente' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [], nextCursor: null });
  });

  it('requires authentication', async () => {
    for (const headers of [{}, { authorization: 'Bearer unknown-token' }]) {
      const response = await post({ term: 'japao' }, headers);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        error: { code: 'UNAUTHENTICATED' },
      });
    }
  });

  it.each([
    [{}],
    [{ term: 'a' }],
    [{ term: '   a   ' }],
    [{ term: 'x'.repeat(101) }],
    [{ term: 'japao', unknown: true }],
    [{ term: 'japao', includeTrash: 'yes' }],
    [{ cursor: 'not a cursor', term: 'japao' }],
    [{ cursor: `9.0.${goalId}`, term: 'japao' }],
    [{ cursor: '0.0.0000', term: 'japao' }],
  ])('rejects the invalid body %j', async (payload) => {
    const response = await post(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(response.body).not.toContain('japao');
  });

  it('never hands the term to the logger, on success or on error', async () => {
    const logger = application.get(PrivacySafeLogger);
    const spies = (
      ['record', 'log', 'error', 'warn', 'debug', 'verbose'] as const
    ).map((method) => vi.spyOn(logger, method));
    const term = 'Sigiloso Japão';

    expect((await post({ term })).statusCode).toBe(200);
    expect((await post({ term, unknown: true })).statusCode).toBe(400);
    for (let index = 0; index < SEARCH_RATE_LIMIT; index += 1) {
      await post({ term });
    }
    expect((await post({ term })).statusCode).toBe(429);

    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(spies[0]?.mock.calls.length).toBeGreaterThan(0);
    for (const fragment of ['sigiloso', 'Sigiloso', 'Japão', 'japao']) {
      expect(logged).not.toContain(fragment);
    }
  });

  it('answers 429 after the per-owner limit, without affecting others', async () => {
    for (let index = 0; index < SEARCH_RATE_LIMIT; index += 1) {
      expect((await post({ term: 'japao' })).statusCode).toBe(200);
    }
    const limited = await post({ term: 'japao' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect((await post({ term: 'japao' }, authB)).statusCode).toBe(200);
  });
});

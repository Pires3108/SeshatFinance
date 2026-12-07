import { foldSearchText } from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  InvalidSearchCursorError,
  InvalidSearchTermError,
  SearchOwnedRecordsUseCase,
  SearchRateLimitedError,
  normalizeSearchTerm,
  searchMatchKinds,
  type OwnedRecordSearchOptions,
  type OwnedRecordSearchReader,
  type OwnedRecordSummary,
  type SearchRateLimiter,
  type SearchRecordLifecycle,
  type SearchRecordType,
} from './search-owned-records.js';

const owner = 'owner-a';
const other = 'owner-b';
const clock = { now: (): Date => new Date('2026-12-07T12:00:00Z') };

type StoredRecord = Readonly<{
  ownerId: string;
  id: string;
  title: string;
  lifecycle: SearchRecordLifecycle;
}>;

/** In-memory reader honoring the port contract. */
class MemoryReader implements OwnedRecordSearchReader {
  public readonly calls: OwnedRecordSearchOptions[] = [];

  public constructor(
    public readonly type: SearchRecordType,
    private readonly records: readonly StoredRecord[],
  ) {}

  public search(
    ownerId: string,
    folded: string,
    options: OwnedRecordSearchOptions,
  ): Promise<readonly OwnedRecordSummary[]> {
    this.calls.push(options);
    const rows = this.records
      .filter((record) => record.ownerId === ownerId)
      .filter(
        (record) => options.includeTrash || record.lifecycle !== 'trashed',
      )
      .flatMap((record) => {
        const text = foldSearchText(record.title);
        const at = text.indexOf(folded);
        if (at < 0) return [];
        const rank = text === folded ? 0 : at === 0 ? 1 : 2;
        return [{ rank, record }];
      })
      .filter(({ rank, record }) => {
        const after = options.after;
        if (after === null) return true;
        if (after.id === null) return rank >= after.rank;
        return (
          rank > after.rank || (rank === after.rank && record.id > after.id)
        );
      })
      .sort((l, r) => l.rank - r.rank || (l.record.id < r.record.id ? -1 : 1))
      .slice(0, options.limit);
    return Promise.resolve(
      rows.map(({ rank, record }) => ({
        accountId: this.type === 'transaction' ? 'account-1' : null,
        id: record.id,
        inTrash: record.lifecycle === 'trashed',
        lifecycle: record.lifecycle,
        matchKind: searchMatchKinds[rank] ?? 'substring',
        subtitle: null,
        title: record.title,
        type: this.type,
      })),
    );
  }
}

class CountingLimiter implements SearchRateLimiter {
  public calls = 0;
  public constructor(private readonly limit = Number.POSITIVE_INFINITY) {}
  public allowAndRecord(): Promise<boolean> {
    this.calls += 1;
    return Promise.resolve(this.calls <= this.limit);
  }
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

function record(
  id: number,
  title: string,
  options: Partial<Pick<StoredRecord, 'ownerId' | 'lifecycle'>> = {},
): StoredRecord {
  return {
    id: uuid(id),
    lifecycle: options.lifecycle ?? 'active',
    ownerId: options.ownerId ?? owner,
    title,
  };
}

function useCase(
  readers: readonly OwnedRecordSearchReader[],
  limiter: SearchRateLimiter = new CountingLimiter(),
): SearchOwnedRecordsUseCase {
  return new SearchOwnedRecordsUseCase(readers, limiter, clock);
}

describe('normalizeSearchTerm', () => {
  it('trims, normalizes and folds the term', () => {
    expect(normalizeSearchTerm('  Ação ')).toBe('acao');
    expect(normalizeSearchTerm('Ão')).toBe('ao');
    expect(normalizeSearchTerm('50%_')).toBe('50%_');
  });

  it('collapses white space runs inside the term to one space', () => {
    expect(normalizeSearchTerm(' Café \t da   manhã ')).toBe('cafe da manha');
    expect(normalizeSearchTerm('a\u00a0\u00a0b')).toBe('a b');
  });

  it.each(['', ' a ', 'ã', 'x'.repeat(101), 'ab\u0000', 'ab\ud800'])(
    'rejects %j',
    (term) => {
      expect(() => normalizeSearchTerm(term)).toThrow(InvalidSearchTermError);
    },
  );

  it('accepts 2 and 100 characters', () => {
    expect(normalizeSearchTerm('ab')).toBe('ab');
    expect(normalizeSearchTerm('é'.repeat(100))).toBe('e'.repeat(100));
  });
});

describe('SearchOwnedRecordsUseCase', () => {
  it('ranks exact, prefix and substring, then type, then id', async () => {
    const goals = new MemoryReader('goal', [
      record(3, 'Viagem'),
      record(1, 'Minha viagem'),
      record(2, 'Viagem ao Japão'),
    ]);
    const accounts = new MemoryReader('account', [
      record(9, 'VIAGEM'),
      record(8, 'Conta viagem'),
    ]);
    const page = await useCase([goals, accounts]).execute({
      actorId: owner,
      term: 'viagem',
    });
    expect(
      page.items.map((item) => [item.matchKind, item.type, item.id]),
    ).toEqual([
      ['exact', 'account', uuid(9)],
      ['exact', 'goal', uuid(3)],
      ['prefix', 'goal', uuid(2)],
      ['substring', 'account', uuid(8)],
      ['substring', 'goal', uuid(1)],
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it('never returns or counts records of another owner', async () => {
    const transactions = new MemoryReader('transaction', [
      record(1, 'Mercado', { ownerId: other }),
      record(2, 'Mercado', { ownerId: other }),
    ]);
    const goals = new MemoryReader('goal', [record(3, 'Mercado')]);
    const page = await useCase([transactions, goals]).execute({
      actorId: owner,
      limit: 1,
      term: 'mercado',
    });
    expect(page.items.map((item) => item.id)).toEqual([uuid(3)]);
    expect(page.nextCursor).toBeNull();
  });

  it('returns an empty page when nothing matches', async () => {
    const page = await useCase([
      new MemoryReader('goal', [record(1, 'Casa')]),
    ]).execute({ actorId: owner, term: 'zz' });
    expect(page).toEqual({ items: [], nextCursor: null });
  });

  it('lists the trash only when selected', async () => {
    const readers = [
      new MemoryReader('investment', [
        record(1, 'Tesouro', { lifecycle: 'trashed' }),
        record(2, 'Tesouro IPCA', { lifecycle: 'archived' }),
      ]),
    ];
    const without = await useCase(readers).execute({
      actorId: owner,
      term: 'tesouro',
    });
    expect(without.items.map((item) => item.lifecycle)).toEqual(['archived']);
    const withTrash = await useCase(readers).execute({
      actorId: owner,
      includeTrash: true,
      term: 'tesouro',
    });
    expect(withTrash.items.map((item) => item.lifecycle)).toEqual([
      'trashed',
      'archived',
    ]);
  });

  it('pages with a stable keyset cursor across types and ranks', async () => {
    const types: SearchRecordType[] = [
      'account',
      'transaction',
      'counterparty',
      'goal',
      'investment',
    ];
    const titles = ['Pix', 'Pix mensal', 'Recebi pix'];
    let n = 0;
    const readers = types.map(
      (type) =>
        new MemoryReader(
          type,
          titles.flatMap((title) => [
            record((n += 1), title),
            record((n += 1), title),
            record((n += 1), title, { ownerId: other }),
          ]),
        ),
    );
    const all = await useCase(readers).execute({
      actorId: owner,
      limit: 50,
      term: 'pix',
    });
    expect(all.items).toHaveLength(30);
    const seen: OwnedRecordSummary[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await useCase(readers).execute({
        actorId: owner,
        cursor,
        limit: 7,
        term: 'pix',
      });
      seen.push(...page.items);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(all.items);
  });

  it('asks each module for one row more than the page, at most', async () => {
    const reader = new MemoryReader('goal', []);
    await useCase([reader]).execute({ actorId: owner, term: 'ab' });
    expect(reader.calls).toEqual([
      { after: null, includeTrash: false, limit: 21 },
    ]);
  });

  it.each(['x', '3.0.' + uuid(1), '0.0.not-a-uuid', '0.0.' + uuid(1) + 'a'])(
    'rejects the cursor %j',
    async (cursor) => {
      await expect(
        useCase([new MemoryReader('goal', [])]).execute({
          actorId: owner,
          cursor,
          term: 'ab',
        }),
      ).rejects.toThrow(InvalidSearchCursorError);
    },
  );

  it('rejects page sizes out of range', async () => {
    await expect(
      useCase([]).execute({ actorId: owner, limit: 51, term: 'ab' }),
    ).rejects.toThrow(RangeError);
  });

  it('refuses searches over the rate limit before reading', async () => {
    const reader = new MemoryReader('goal', [record(1, 'Casa')]);
    const search = useCase([reader], new CountingLimiter(1));
    await search.execute({ actorId: owner, term: 'casa' });
    await expect(
      search.execute({ actorId: owner, term: 'casa' }),
    ).rejects.toThrow(SearchRateLimitedError);
    expect(reader.calls).toHaveLength(1);
  });

  it('does not count invalid requests against the limit', async () => {
    const limiter = new CountingLimiter();
    await expect(
      useCase([], limiter).execute({ actorId: owner, term: 'a' }),
    ).rejects.toThrow(InvalidSearchTermError);
    expect(limiter.calls).toBe(0);
  });
});

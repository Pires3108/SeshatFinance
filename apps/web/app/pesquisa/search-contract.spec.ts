import { describe, expect, it } from 'vitest';

import {
  groupResults,
  isSearchPage,
  pageResult,
  recordResult,
  resultCountMessage,
  type SearchRecord,
} from './search-contract';

const goal: SearchRecord = {
  type: 'goal',
  id: '018f2f6e-7c1a-7b3e-9f00-000000000001',
  title: 'Viagem à praia',
  subtitle: null,
  lifecycle: 'paused',
  matchKind: 'substring',
  route: '/metas#018f2f6e-7c1a-7b3e-9f00-000000000001',
};

describe('search response', () => {
  it('accepts a page of owned summaries', () => {
    expect(isSearchPage({ items: [goal], nextCursor: 'abc' })).toBe(true);
    expect(isSearchPage({ items: [], nextCursor: null })).toBe(true);
  });

  it('rejects unknown types, lifecycles and routes outside the app', () => {
    expect(
      isSearchPage({ items: [{ ...goal, type: 'card' }], nextCursor: null }),
    ).toBe(false);
    expect(
      isSearchPage({
        items: [{ ...goal, lifecycle: 'gone' }],
        nextCursor: null,
      }),
    ).toBe(false);
    for (const route of [
      'https://evil.test/',
      '//evil.test',
      'javascript:alert(1)',
      '/entidades?next=//evil.test',
      '/entidades?lifecycle=archived',
    ])
      expect(
        isSearchPage({ items: [{ ...goal, route }], nextCursor: null }),
      ).toBe(false);
    expect(isSearchPage({ items: [goal] })).toBe(false);
  });

  it('accepts the trash view hint before the record fragment', () => {
    expect(
      isSearchPage({
        items: [
          {
            ...goal,
            lifecycle: 'trashed',
            route: `/entidades?lifecycle=trashed#${goal.id}`,
            type: 'counterparty',
          },
        ],
        nextCursor: null,
      }),
    ).toBe(true);
  });
});

describe('search presentation', () => {
  it('groups pages first and records by type in a fixed order', () => {
    const groups = groupResults([
      recordResult(goal),
      recordResult({
        ...goal,
        id: goal.id.replace('1', '2'),
        type: 'account',
        route: '/contas/x',
      }),
      pageResult({
        route: '/metas',
        label: 'Metas',
        description: 'd',
        keywords: [],
        matchKind: 'exact',
      }),
    ]);
    expect(
      groups.map((group) => [group.heading, group.results.length]),
    ).toEqual([
      ['Páginas', 1],
      ['Contas', 1],
      ['Metas', 1],
    ]);
  });

  it('announces counts only, never the matched content', () => {
    expect(resultCountMessage(0, false)).toBe('Nenhum resultado encontrado.');
    expect(resultCountMessage(1, false)).toBe('1 resultado encontrado.');
    expect(resultCountMessage(21, true)).toBe(
      '21 resultados encontrados. Há mais resultados para carregar.',
    );
  });
});

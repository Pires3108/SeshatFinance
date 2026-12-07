import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  foldSearchText,
  navigationCatalog,
  searchNavigationCatalog,
  type NavigationEntry,
} from './navigation-catalog';

const appDir = resolve(import.meta.dirname, '../app');

describe('navigation catalog', () => {
  it('points only at existing pages, each listed once', () => {
    const routes = navigationCatalog.map((entry) => entry.route);
    expect(new Set(routes).size).toBe(routes.length);
    for (const route of routes)
      expect(existsSync(resolve(appDir, `.${route}`, 'page.tsx')), route).toBe(
        true,
      );
  });

  it('folds case and diacritics', () => {
    expect(foldSearchText('  ÓRÇAMENTOS  de  Viagem ')).toBe(
      'orcamentos de viagem',
    );
  });

  it('matches labels and keywords without case or accents', () => {
    expect(searchNavigationCatalog('ORCAMENTO').map((m) => m.route)).toEqual([
      '/orcamentos',
    ]);
    expect(searchNavigationCatalog('fatura').map((m) => m.route)).toContain(
      '/cartoes',
    );
  });

  it('orders exact, prefix and substring matches, then by catalog order', () => {
    const catalog: readonly NavigationEntry[] = [
      { route: '/c', label: 'Minhas metas', description: '', keywords: [] },
      { route: '/b', label: 'Metas futuras', description: '', keywords: [] },
      { route: '/a', label: 'Outro', description: '', keywords: ['metas'] },
    ];
    expect(
      searchNavigationCatalog('Métas', catalog).map((m) => [
        m.route,
        m.matchKind,
      ]),
    ).toEqual([
      ['/a', 'exact'],
      ['/b', 'prefix'],
      ['/c', 'substring'],
    ]);
  });

  it('treats the term literally and ignores terms shorter than 2', () => {
    expect(searchNavigationCatalog('.*')).toEqual([]);
    expect(searchNavigationCatalog('%')).toEqual([]);
    expect(searchNavigationCatalog(' m ')).toEqual([]);
  });
});

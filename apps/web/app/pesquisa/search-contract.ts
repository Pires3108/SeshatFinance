import type { paths } from '@seshat/contracts';

import type { NavigationMatch } from '../../lib/navigation-catalog';
import { displayDescription } from '../transactions/transaction-description';

export type SearchPage =
  paths['/api/v1/search']['post']['responses'][200]['content']['application/json'];
export type SearchRecord = SearchPage['items'][number];
export type SearchRecordType = SearchRecord['type'];
export type SearchLifecycle = SearchRecord['lifecycle'];

export type ResultGroupKey = 'page' | SearchRecordType;

export type SearchResult = Readonly<{
  key: string;
  group: ResultGroupKey;
  title: string;
  subtitle: string | null;
  lifecycle: SearchLifecycle;
  route: string;
}>;

export type ResultGroup = Readonly<{
  key: ResultGroupKey;
  heading: string;
  results: readonly SearchResult[];
}>;

/** Singular label shown next to each result. */
export const typeLabels: Readonly<Record<ResultGroupKey, string>> = {
  page: 'Página',
  account: 'Conta',
  transaction: 'Movimentação',
  counterparty: 'Entidade',
  goal: 'Meta',
  investment: 'Investimento',
};

const groupHeadings: Readonly<Record<ResultGroupKey, string>> = {
  page: 'Páginas',
  account: 'Contas',
  transaction: 'Movimentações',
  counterparty: 'Entidades',
  goal: 'Metas',
  investment: 'Investimentos',
};

const groupOrder: readonly ResultGroupKey[] = [
  'page',
  'account',
  'transaction',
  'counterparty',
  'goal',
  'investment',
];

/** Badge for records outside the active lifecycle; none for active ones. */
export const lifecycleLabels: Readonly<Record<SearchLifecycle, string | null>> =
  {
    active: null,
    paused: 'Pausada',
    inactive: 'Inativa',
    archived: 'Arquivado',
    trashed: 'Na lixeira',
  };

const types = new Set<string>(groupOrder.filter((key) => key !== 'page'));
const lifecycles = new Set<string>(Object.keys(lifecycleLabels));
const matchKinds = new Set<string>(['exact', 'prefix', 'substring']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/**
 * Only same-origin app paths: never an absolute or protocol-relative URL.
 * The only query allowed is the trash view hint.
 */
const APP_ROUTE =
  /^\/(?!\/)[A-Za-z0-9\-/]*(?:\?lifecycle=trashed)?(?:#[0-9a-f-]{36})?$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSearchRecord(value: unknown): value is SearchRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    UUID.test(value.id) &&
    typeof value.type === 'string' &&
    types.has(value.type) &&
    typeof value.title === 'string' &&
    (value.subtitle === null || typeof value.subtitle === 'string') &&
    typeof value.lifecycle === 'string' &&
    lifecycles.has(value.lifecycle) &&
    typeof value.matchKind === 'string' &&
    matchKinds.has(value.matchKind) &&
    typeof value.route === 'string' &&
    APP_ROUTE.test(value.route)
  );
}

export function isSearchPage(value: unknown): value is SearchPage {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(isSearchRecord) &&
    (value.nextCursor === null ||
      (typeof value.nextCursor === 'string' && value.nextCursor.length > 0))
  );
}

export function pageResult(match: NavigationMatch): SearchResult {
  return {
    key: `page:${match.route}`,
    group: 'page',
    title: match.label,
    subtitle: match.description,
    lifecycle: 'active',
    route: match.route,
  };
}

export function recordResult(record: SearchRecord): SearchResult {
  return {
    key: `${record.type}:${record.id}`,
    group: record.type,
    title:
      record.type === 'transaction'
        ? (displayDescription(record.title) ?? record.title)
        : record.title,
    subtitle: record.subtitle,
    lifecycle: record.lifecycle,
    route: record.route,
  };
}

/** Results grouped by type in a fixed order; empty groups are omitted. */
export function groupResults(
  results: readonly SearchResult[],
): readonly ResultGroup[] {
  return groupOrder
    .map((key) => ({
      key,
      heading: groupHeadings[key],
      results: results.filter((result) => result.group === key),
    }))
    .filter((group) => group.results.length > 0);
}

/** Polite announcement: only counts, never the content of the results. */
export function resultCountMessage(count: number, hasMore: boolean): string {
  if (count === 0) return 'Nenhum resultado encontrado.';
  const base =
    count === 1
      ? '1 resultado encontrado.'
      : `${String(count)} resultados encontrados.`;
  return hasMore ? `${base} Há mais resultados para carregar.` : base;
}

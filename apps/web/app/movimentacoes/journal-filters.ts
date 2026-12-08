import type { paths } from '@seshat/contracts';

import { formatBalance } from '../accounts/account-presentation';

/**
 * Combinable journal filters (US-069, ADR-049). The page URL carries only
 * ids, civil dates, enums and flags: never amounts, descriptions, names or
 * the paging cursor.
 */
export type JournalPage =
  paths['/api/v1/transactions/journal']['get']['responses'][200]['content']['application/json'];
export type JournalItem = JournalPage['items'][number];
export type JournalTotal = JournalPage['totals'][number];
export type JournalSort = JournalPage['sort'];
export type JournalDirection = JournalPage['direction'];
export type Kind = JournalItem['kind'];
export type Flag = 'true' | 'false';

export const ID_FILTERS = [
  'accountId',
  'categoryId',
  'counterpartyId',
  'costCenterId',
  'tagId',
] as const;
export type IdFilter = (typeof ID_FILTERS)[number];
export const FLAG_FILTERS = ['subscription', 'debt', 'installment'] as const;
export type FlagFilter = (typeof FLAG_FILTERS)[number];

export type JournalFilters = Readonly<{
  /** Half-open civil period `[from, to)`; null until the default month is known. */
  from: string | null;
  to: string | null;
  ids: Readonly<Record<IdFilter, readonly string[]>>;
  kind: Kind | null;
  flags: Readonly<Record<FlagFilter, Flag | null>>;
  /** `lifecycle=trashed`: the API then lists only the trash. */
  trashed: boolean;
  sort: JournalSort;
  direction: JournalDirection;
}>;

/** The page query selecting this view; the temporal view is the default. */
export const VIEW_KEY = 'visao';
export const VIEW_VALUE = 'filtros';
export const MAX_IDS = 50;
export const PAGE_SIZE = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MONTH = /^(\d{4})-(\d{2})$/u;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function isCivilDate(value: string): boolean {
  if (!CIVIL_DATE.test(value)) return false;
  const date = new Date(`${value}T12:00:00.000Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

function isFlag(value: string | null): value is Flag {
  return value === 'true' || value === 'false';
}

/** One value per id filter, built without casts. */
export function perIdFilter<T>(
  make: (key: IdFilter) => T,
): Record<IdFilter, T> {
  return {
    accountId: make('accountId'),
    categoryId: make('categoryId'),
    counterpartyId: make('counterpartyId'),
    costCenterId: make('costCenterId'),
    tagId: make('tagId'),
  };
}

export function emptyFilters(): JournalFilters {
  return {
    from: null,
    to: null,
    ids: {
      accountId: [],
      categoryId: [],
      counterpartyId: [],
      costCenterId: [],
      tagId: [],
    },
    kind: null,
    flags: { subscription: null, debt: null, installment: null },
    trashed: false,
    sort: 'date',
    direction: 'asc',
  };
}

type Query =
  | URLSearchParams
  | Readonly<Record<string, string | readonly string[] | undefined>>;

function all(query: Query, key: string): readonly string[] {
  if (query instanceof URLSearchParams) return query.getAll(key);
  const value = query[key];
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : value;
}

/** The single value of a key, or null when absent or repeated. */
function one(query: Query, key: string): string | null {
  const values = all(query, key);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/**
 * Filters from the page URL. Unknown keys (an amount, a description, a
 * cursor) and malformed values are ignored, never echoed back.
 */
export function parseFilters(query: Query): JournalFilters {
  const base = emptyFilters();
  const from = one(query, 'from');
  const to = one(query, 'to');
  const period =
    from !== null &&
    to !== null &&
    isCivilDate(from) &&
    isCivilDate(to) &&
    from < to
      ? { from, to }
      : { from: null, to: null };
  const ids = perIdFilter((key) =>
    [
      ...new Set(
        all(query, key)
          .filter(isUuid)
          .map((id) => id.toLowerCase()),
      ),
    ]
      .sort()
      .slice(0, MAX_IDS),
  );
  const flag = (key: FlagFilter): Flag | null => {
    const value = one(query, key);
    return isFlag(value) ? value : null;
  };
  const flags = {
    subscription: flag('subscription'),
    debt: flag('debt'),
    installment: flag('installment'),
  };
  const kind = one(query, 'kind');
  const sort = one(query, 'sort');
  const direction = one(query, 'direction');
  return {
    ...base,
    ...period,
    ids,
    flags,
    kind: kind === 'income' || kind === 'expense' ? kind : null,
    trashed: one(query, 'lifecycle') === 'trashed',
    sort: sort === 'amount' ? 'amount' : 'date',
    direction: direction === 'desc' ? 'desc' : 'asc',
  };
}

function appendFilters(params: URLSearchParams, filters: JournalFilters): void {
  if (filters.from !== null && filters.to !== null) {
    params.set('from', filters.from);
    params.set('to', filters.to);
  }
  for (const key of ID_FILTERS)
    for (const id of filters.ids[key]) params.append(key, id);
  if (filters.kind !== null) params.set('kind', filters.kind);
  for (const key of FLAG_FILTERS) {
    const value = filters.flags[key];
    if (value !== null) params.set(key, value);
  }
  if (filters.trashed) params.set('lifecycle', 'trashed');
  if (filters.sort !== 'date') params.set('sort', filters.sort);
  if (filters.direction !== 'asc') params.set('direction', filters.direction);
}

/** Query of the page URL: the view selector plus the filters, nothing else. */
export function pageQuery(filters: JournalFilters): string {
  const params = new URLSearchParams({ [VIEW_KEY]: VIEW_VALUE });
  appendFilters(params, filters);
  return params.toString();
}

/** Query of the web journal route; null while the period is unknown. */
export function journalQuery(
  filters: JournalFilters,
  cursor: string | null,
): string | null {
  if (filters.from === null || filters.to === null) return null;
  const params = new URLSearchParams();
  appendFilters(params, filters);
  if (filters.sort === 'date') params.set('sort', 'date');
  if (filters.direction === 'asc') params.set('direction', 'asc');
  params.set('limit', String(PAGE_SIZE));
  if (cursor !== null) params.set('cursor', cursor);
  return params.toString();
}

export function hasActiveFilters(filters: JournalFilters): boolean {
  return (
    ID_FILTERS.some((key) => filters.ids[key].length > 0) ||
    filters.kind !== null ||
    FLAG_FILTERS.some((key) => filters.flags[key] !== null) ||
    filters.trashed
  );
}

/** Keeps the period and the ordering; drops every other filter. */
export function clearFilters(filters: JournalFilters): JournalFilters {
  const empty = emptyFilters();
  return {
    ...empty,
    from: filters.from,
    to: filters.to,
    sort: filters.sort,
    direction: filters.direction,
  };
}

export function toggleId(
  filters: JournalFilters,
  key: IdFilter,
  id: string,
): JournalFilters {
  const current = filters.ids[key];
  const next = current.includes(id)
    ? current.filter((value) => value !== id)
    : [...current, id].sort().slice(0, MAX_IDS);
  return { ...filters, ids: { ...filters.ids, [key]: next } };
}

/* Period helpers: civil dates only, computed on UTC noon to avoid DST. */

function utc(date: string): Date {
  return new Date(`${date}T12:00:00.000Z`);
}

export function addDays(date: string, days: number): string {
  const value = utc(date);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/**
 * Noon UTC of the first day of a month. `Date.UTC` maps years 0-99 to
 * 1900-1999, so the year is set apart with `setUTCFullYear`.
 */
function monthStart(year: number, index: number): Date {
  const value = new Date(Date.UTC(2000, 0, 1, 12));
  value.setUTCFullYear(year, index, 1);
  return value;
}

/** `[first day, first day of next month)` of a `YYYY-MM` month. */
export function monthPeriod(
  month: string,
): Readonly<{ from: string; to: string }> | null {
  const match = MONTH.exec(month);
  if (match === null) return null;
  const year = Number(match[1]);
  const index = Number(match[2]) - 1;
  if (index < 0 || index > 11 || year < 2 || year > 9997) return null;
  const from = monthStart(year, index);
  const to = monthStart(year, index + 1);
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
  };
}

/** The `YYYY-MM` month the period covers exactly, or null for a custom one. */
export function periodMonth(filters: JournalFilters): string | null {
  if (filters.from === null) return null;
  const month = filters.from.slice(0, 7);
  const period = monthPeriod(month);
  return period?.from === filters.from && period.to === filters.to
    ? month
    : null;
}

export function shiftMonth(month: string, direction: -1 | 1): string {
  const [year = 0, index = 1] = month.split('-').map(Number);
  return monthStart(year, index - 1 + direction)
    .toISOString()
    .slice(0, 7);
}

/** Today's `YYYY-MM-DD` in the holder's IANA time zone. */
export function civilToday(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const value = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

export function formatCivilDate(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day ?? ''}/${month ?? ''}/${year ?? ''}`;
}

export function periodLabel(filters: JournalFilters): string {
  if (filters.from === null || filters.to === null) return '';
  const month = periodMonth(filters);
  if (month !== null)
    return new Intl.DateTimeFormat('pt-BR', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(utc(`${month}-15`));
  return `${formatCivilDate(filters.from)} a ${formatCivilDate(addDays(filters.to, -1))}`;
}

/* Presentation. */

export const flagLabels: Readonly<
  Record<FlagFilter, Readonly<{ name: string; yes: string; no: string }>>
> = {
  subscription: {
    name: 'Assinatura',
    yes: 'Somente assinaturas',
    no: 'Sem assinaturas',
  },
  debt: {
    name: 'Dívida',
    yes: 'Somente pagamentos de dívida',
    no: 'Sem pagamentos de dívida',
  },
  installment: {
    name: 'Parcela',
    yes: 'Somente parcelas',
    no: 'Sem parcelas',
  },
};

export const kindLabels: Readonly<Record<Kind, string>> = {
  income: 'Receitas',
  expense: 'Despesas',
};

export const idFilterLabels: Readonly<Record<IdFilter, string>> = {
  accountId: 'Conta',
  categoryId: 'Categoria',
  counterpartyId: 'Entidade',
  costCenterId: 'Centro de custo',
  tagId: 'Etiqueta',
};

export const sortLabels: Readonly<Record<JournalSort, string>> = {
  date: 'Data',
  amount: 'Valor',
};

export const directionLabels: Readonly<Record<JournalDirection, string>> = {
  asc: 'Crescente',
  desc: 'Decrescente',
};

export type Chip = Readonly<{
  key: string;
  label: string;
  remove: (filters: JournalFilters) => JournalFilters;
}>;

/** One removable chip per active filter, named from the loaded lookups. */
export function filterChips(
  filters: JournalFilters,
  names: Readonly<Record<IdFilter, ReadonlyMap<string, string>>>,
): readonly Chip[] {
  const chips: Chip[] = [];
  for (const key of ID_FILTERS)
    for (const id of filters.ids[key])
      chips.push({
        key: `${key}:${id}`,
        label: `${idFilterLabels[key]}: ${names[key].get(id) ?? 'indisponível'}`,
        remove: (current) => toggleId(current, key, id),
      });
  if (filters.kind !== null)
    chips.push({
      key: 'kind',
      label: `Tipo: ${kindLabels[filters.kind]}`,
      remove: (current) => ({ ...current, kind: null }),
    });
  for (const key of FLAG_FILTERS) {
    const value = filters.flags[key];
    if (value !== null)
      chips.push({
        key,
        label: value === 'true' ? flagLabels[key].yes : flagLabels[key].no,
        remove: (current) => ({
          ...current,
          flags: { ...current.flags, [key]: null },
        }),
      });
  }
  if (filters.trashed)
    chips.push({
      key: 'lifecycle',
      label: 'Ver lixeira',
      remove: (current) => ({ ...current, trashed: false }),
    });
  return chips;
}

export function formatAmount(
  amount: string,
  currencyCode: string,
  currencyMinorUnitScale: number,
): string {
  return formatBalance({ amount, currencyCode, currencyMinorUnitScale });
}

export type TotalLine = Readonly<{
  currencyCode: string;
  inflow: string;
  outflow: string;
  net: string;
  count: number;
}>;

/**
 * One line per currency, in the API's order: amounts are formatted from their
 * decimal strings and never added across currencies.
 */
export function totalLines(
  totals: readonly JournalTotal[],
): readonly TotalLine[] {
  return totals.map((total) => ({
    currencyCode: total.currencyCode,
    inflow: formatAmount(
      total.inflow,
      total.currencyCode,
      total.currencyMinorUnitScale,
    ),
    outflow: formatAmount(
      total.outflow,
      total.currencyCode,
      total.currencyMinorUnitScale,
    ),
    net: formatAmount(
      total.net,
      total.currencyCode,
      total.currencyMinorUnitScale,
    ),
    count: total.count,
  }));
}

/** Polite announcement: only counts, never descriptions or amounts. */
/** `trashed`: the list shows only the trash, and the message says so. */
export function countMessage(
  shown: number,
  matching: number,
  trashed = false,
): string {
  const where = trashed ? ' na lixeira' : '';
  if (matching === 0) return `Nenhuma movimentação${where} encontrada.`;
  const of =
    matching === 1
      ? `1 movimentação${where}`
      : `${String(matching)} movimentações${where}`;
  return shown >= matching
    ? `${of} encontrada${matching === 1 ? '' : 's'}.`
    : `Exibindo ${String(shown)} de ${of}.`;
}

/* Response guard. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UNSIGNED = /^\d+(?:\.\d+)?$/u;
const SIGNED = /^-?\d+(?:\.\d+)?$/u;

function isCurrency(value: Record<string, unknown>): boolean {
  return (
    typeof value.currencyCode === 'string' &&
    /^[A-Z]{3}$/u.test(value.currencyCode) &&
    typeof value.currencyMinorUnitScale === 'number' &&
    Number.isInteger(value.currencyMinorUnitScale) &&
    value.currencyMinorUnitScale >= 0 &&
    value.currencyMinorUnitScale <= 18
  );
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isItem(value: unknown): value is JournalItem {
  return (
    isRecord(value) &&
    isCurrency(value) &&
    typeof value.id === 'string' &&
    isUuid(value.id) &&
    typeof value.accountId === 'string' &&
    typeof value.amount === 'string' &&
    UNSIGNED.test(value.amount) &&
    (value.kind === 'income' || value.kind === 'expense') &&
    typeof value.occurredAt === 'string' &&
    !Number.isNaN(Date.parse(value.occurredAt)) &&
    typeof value.civilDate === 'string' &&
    isCivilDate(value.civilDate) &&
    typeof value.timeZone === 'string' &&
    isNullableString(value.description) &&
    isNullableString(value.counterpartyName) &&
    (value.lifecycle === 'active' ||
      value.lifecycle === 'archived' ||
      value.lifecycle === 'trashed') &&
    typeof value.subscription === 'boolean' &&
    typeof value.cardSettlement === 'boolean' &&
    typeof value.accountTrashed === 'boolean'
  );
}

function isTotal(value: unknown): value is JournalTotal {
  return (
    isRecord(value) &&
    isCurrency(value) &&
    typeof value.inflow === 'string' &&
    SIGNED.test(value.inflow) &&
    typeof value.outflow === 'string' &&
    SIGNED.test(value.outflow) &&
    typeof value.net === 'string' &&
    SIGNED.test(value.net) &&
    typeof value.count === 'number' &&
    Number.isInteger(value.count) &&
    value.count >= 0
  );
}

export function isJournalPage(value: unknown): value is JournalPage {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(isItem) &&
    Array.isArray(value.totals) &&
    value.totals.every(isTotal) &&
    (value.nextCursor === null ||
      (typeof value.nextCursor === 'string' && value.nextCursor.length > 0))
  );
}

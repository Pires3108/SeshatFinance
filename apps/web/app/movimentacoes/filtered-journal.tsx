'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { parseCounterparties } from '../entidades/counterparty-contract';
import {
  addDays,
  civilToday,
  clearFilters,
  countMessage,
  directionLabels,
  filterChips,
  flagLabels,
  FLAG_FILTERS,
  formatAmount,
  formatCivilDate,
  hasActiveFilters,
  ID_FILTERS,
  isCivilDate,
  isJournalPage,
  journalQuery,
  kindLabels,
  monthPeriod,
  pageQuery,
  perIdFilter,
  periodLabel,
  periodMonth,
  shiftMonth,
  sortLabels,
  toggleId,
  totalLines,
  type FlagFilter,
  type IdFilter,
  type JournalFilters,
  type JournalItem,
  type JournalPage,
  type JournalTotal,
} from './journal-filters';

type Failure = 'unauthorized' | 'invalid' | 'unavailable';
type Option = Readonly<{ id: string; name: string; depth: number }>;
type Options = Readonly<Record<IdFilter, readonly Option[]>>;
type Lookups =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed' }>
  | Readonly<{ status: 'ready'; options: Options }>;
type Listing =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'failed'; failure: Failure }>
  | Readonly<{
      kind: 'ready';
      items: readonly JournalItem[];
      totals: readonly JournalTotal[];
      nextCursor: string | null;
    }>;
type More = 'idle' | 'loading' | Failure;
type Outcome =
  | Readonly<{ ok: true; page: JournalPage }>
  | Readonly<{ ok: false; failure: Failure }>;

const failureCopy: Readonly<Record<Failure, string>> = {
  unauthorized: 'Sua sessão expirou. Entre novamente para consultar.',
  invalid:
    'Não foi possível usar esta combinação de filtros. Revise o período e tente novamente.',
  unavailable: 'Não foi possível carregar as movimentações.',
};

const optionPlurals: Readonly<Record<IdFilter, string>> = {
  accountId: 'Contas',
  categoryId: 'Categorias',
  counterpartyId: 'Entidades',
  costCenterId: 'Centros de custo',
  tagId: 'Etiquetas',
};

async function requestPage(
  filters: JournalFilters,
  cursor: string | null,
  signal: AbortSignal,
): Promise<Outcome | null> {
  const query = journalQuery(filters, cursor);
  if (query === null) return null;
  try {
    const response = await fetch(`/api/transactions/journal?${query}`, {
      cache: 'no-store',
      signal,
    });
    if (response.status === 401) return { ok: false, failure: 'unauthorized' };
    if (response.status === 400) return { ok: false, failure: 'invalid' };
    const data: unknown = response.ok ? await response.json() : null;
    return isJournalPage(data)
      ? { ok: true, page: data }
      : { ok: false, failure: 'unavailable' };
  } catch {
    return signal.aborted ? null : { ok: false, failure: 'unavailable' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `{ id, name }` rows of a lookup list; malformed rows are skipped. */
function namedRows(
  value: unknown,
): readonly Readonly<{ id: string; name: string; parent: string | null }>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row: unknown) => {
    const item = isRecord(row) && isRecord(row.account) ? row.account : row;
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.name !== 'string'
    )
      return [];
    return [
      {
        id: item.id.toLowerCase(),
        name: item.name,
        parent:
          typeof item.parentCategoryId === 'string'
            ? item.parentCategoryId.toLowerCase()
            : null,
      },
    ];
  });
}

function byName(a: Option, b: Option): number {
  return a.name.localeCompare(b.name, 'pt-BR');
}

function flat(rows: ReturnType<typeof namedRows>): readonly Option[] {
  const unique = new Map(
    rows.map((row) => [row.id, { id: row.id, name: row.name, depth: 0 }]),
  );
  return [...unique.values()].sort(byName);
}

/** Categories with each subcategory right after its parent. */
function categoryTree(rows: ReturnType<typeof namedRows>): readonly Option[] {
  const parents = rows
    .filter((row) => row.parent === null)
    .map((row) => ({ id: row.id, name: row.name, depth: 0 }))
    .sort(byName);
  const known = new Set(parents.map((parent) => parent.id));
  const children = (id: string): Option[] =>
    rows
      .filter((row) => row.parent === id)
      .map((row) => ({ id: row.id, name: row.name, depth: 1 }))
      .sort(byName);
  const orphans = rows
    .filter((row) => row.parent !== null && !known.has(row.parent))
    .map((row) => ({ id: row.id, name: row.name, depth: 0 }));
  return [
    ...parents.flatMap((parent) => [parent, ...children(parent.id)]),
    ...orphans.sort(byName),
  ];
}

async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (!response.ok) throw new Error('lookup unavailable');
  return response.json();
}

async function loadOptions(signal: AbortSignal): Promise<Options> {
  const [active, archived, categories, counterparties, costCenters, tags] =
    await Promise.all([
      readJson('/api/accounts?lifecycle=active', signal),
      readJson('/api/accounts?lifecycle=archived', signal),
      readJson('/api/categories', signal),
      readJson('/api/counterparties', signal),
      readJson('/api/cost-centers', signal),
      readJson('/api/tags', signal),
    ]);
  const parties = parseCounterparties(counterparties) ?? [];
  return {
    accountId: flat([...namedRows(active), ...namedRows(archived)]),
    categoryId: categoryTree(namedRows(categories)),
    counterpartyId: flat(
      parties.map((party) => ({
        id: party.id.toLowerCase(),
        name: party.name,
        parent: null,
      })),
    ),
    costCenterId: flat(namedRows(costCenters)),
    tagId: flat(namedRows(tags)),
  };
}

function timeLabel(instant: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
    }).format(new Date(instant));
  } catch {
    return '';
  }
}

function itemBadges(item: JournalItem): readonly string[] {
  const badges: string[] = [];
  if (item.subscription) badges.push('Assinatura');
  if (item.cardSettlement) badges.push('Pagamento de fatura');
  if (item.lifecycle === 'archived') badges.push('Arquivada');
  if (item.lifecycle === 'trashed') badges.push('Na lixeira');
  if (item.accountTrashed) badges.push('Conta na lixeira');
  return badges;
}

/**
 * Combinable journal (US-069): filters in the page URL, ordering by date or
 * amount, keyset pages and per-currency totals of the whole selection.
 */
export function FilteredJournal({
  initialFilters,
}: Readonly<{ initialFilters: JournalFilters }>): ReactNode {
  const [filters, setFilters] = useState<JournalFilters>(initialFilters);
  const [listing, setListing] = useState<Listing>({ kind: 'loading' });
  const [more, setMore] = useState<More>('idle');
  const [lookups, setLookups] = useState<Lookups>({ status: 'loading' });
  const [customOpen, setCustomOpen] = useState(
    initialFilters.from !== null && periodMonth(initialFilters) === null,
  );
  const [customFrom, setCustomFrom] = useState(initialFilters.from ?? '');
  const [customTo, setCustomTo] = useState(
    initialFilters.to === null ? '' : addDays(initialFilters.to, -1),
  );
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [profileFailure, setProfileFailure] = useState<Failure | null>(null);
  const controller = useRef<AbortController | null>(null);
  const failureRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  const focusItem = useRef<string | null>(null);

  // The default period is the current month in the holder's time zone.
  useEffect(() => {
    if (initialFilters.from !== null) return;
    const abort = new AbortController();
    async function initialize(): Promise<void> {
      try {
        const response = await fetch('/api/users/me/profile', {
          cache: 'no-store',
          signal: abort.signal,
        });
        if (response.status === 401) {
          setProfileFailure('unauthorized');
          return;
        }
        const profile: unknown = response.ok ? await response.json() : null;
        if (!isRecord(profile) || typeof profile.timeZone !== 'string') {
          setProfileFailure('unavailable');
          return;
        }
        const period = monthPeriod(civilToday(profile.timeZone).slice(0, 7));
        if (period === null) {
          setProfileFailure('unavailable');
          return;
        }
        setFilters((current) =>
          current.from === null ? { ...current, ...period } : current,
        );
      } catch {
        if (!abort.signal.aborted) setProfileFailure('unavailable');
      }
    }
    void initialize();
    return () => {
      abort.abort();
    };
  }, [initialFilters.from]);

  useEffect(() => {
    const abort = new AbortController();
    loadOptions(abort.signal)
      .then((options) => {
        setLookups({ status: 'ready', options });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLookups({ status: 'failed' });
      });
    return () => {
      abort.abort();
    };
  }, []);

  const load = useCallback(async (next: JournalFilters): Promise<void> => {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setListing({ kind: 'loading' });
    setMore('idle');
    const outcome = await requestPage(next, null, abort.signal);
    if (outcome === null || controller.current !== abort) return;
    setListing(
      outcome.ok
        ? {
            kind: 'ready',
            items: outcome.page.items,
            totals: outcome.page.totals,
            nextCursor: outcome.page.nextCursor,
          }
        : { kind: 'failed', failure: outcome.failure },
    );
  }, []);

  // Every change of filters or ordering restarts from the first page.
  useEffect(() => {
    if (filters.from === null) return;
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}?${pageQuery(filters)}`,
    );
    void load(filters);
  }, [filters, load]);

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );

  useEffect(() => {
    if (listing.kind === 'failed' || profileFailure !== null)
      failureRef.current?.focus();
  }, [listing, profileFailure]);

  useEffect(() => {
    if (focusItem.current === null) return;
    document.getElementById(`journal-item-${focusItem.current}`)?.focus();
    focusItem.current = null;
  }, [listing]);

  async function loadMore(): Promise<void> {
    if (listing.kind !== 'ready' || listing.nextCursor === null) return;
    if (more === 'loading') return;
    const abort = controller.current ?? new AbortController();
    setMore('loading');
    const outcome = await requestPage(
      filters,
      listing.nextCursor,
      abort.signal,
    );
    if (outcome === null || controller.current !== abort) return;
    if (!outcome.ok) {
      setMore(outcome.failure);
      return;
    }
    setMore('idle');
    const known = new Set(listing.items.map((item) => item.id));
    const added = outcome.page.items.filter((item) => !known.has(item.id));
    focusItem.current = added[0]?.id ?? null;
    // Totals cover the whole selection: the first page's stay in place.
    setListing({
      ...listing,
      items: [...listing.items, ...added],
      nextCursor: outcome.page.nextCursor,
    });
  }

  function change(next: JournalFilters): void {
    setFilters(next);
  }

  const names = useMemo(() => {
    const options = lookups.status === 'ready' ? lookups.options : null;
    return perIdFilter<ReadonlyMap<string, string>>(
      (key) =>
        new Map(
          (options?.[key] ?? []).map((option) => [option.id, option.name]),
        ),
    );
  }, [lookups]);
  const chips = filterChips(filters, names);
  const month = periodMonth(filters);
  const matching =
    listing.kind === 'ready'
      ? listing.totals.reduce((sum, line) => sum + line.count, 0)
      : 0;

  function applyCustomPeriod(): void {
    if (
      !isCivilDate(customFrom) ||
      !isCivilDate(customTo) ||
      customTo < customFrom
    ) {
      setPeriodError(
        'Informe datas válidas, com a data final igual ou posterior à inicial.',
      );
      return;
    }
    setPeriodError(null);
    change({ ...filters, from: customFrom, to: addDays(customTo, 1) });
  }

  function setMonth(value: string): void {
    const period = monthPeriod(value);
    if (period !== null) change({ ...filters, ...period });
  }

  function removeChip(next: JournalFilters): void {
    change(next);
    chipsRef.current?.focus();
  }

  return (
    <>
      <p className="account-note">
        Combine filtros para encontrar movimentações e veja os totais por moeda
        da seleção.{' '}
        <Link href="/movimentacoes">Ver por dia, semana ou mês</Link>
      </p>
      <section aria-label="Filtros" className="journal-filters">
        <fieldset className="journal-period">
          <legend>Período</legend>
          <div className="journal-row">
            <label>
              <input
                checked={!customOpen}
                name="journal-period-mode"
                onChange={() => {
                  setCustomOpen(false);
                  setPeriodError(null);
                  if (month === null && filters.from !== null)
                    setMonth(filters.from.slice(0, 7));
                }}
                type="radio"
              />{' '}
              Por mês
            </label>
            <label>
              <input
                checked={customOpen}
                name="journal-period-mode"
                onChange={() => {
                  setCustomOpen(true);
                  setCustomFrom(filters.from ?? '');
                  setCustomTo(
                    filters.to === null ? '' : addDays(filters.to, -1),
                  );
                }}
                type="radio"
              />{' '}
              Período personalizado
            </label>
          </div>
          {customOpen ? (
            <div className="journal-row">
              <label htmlFor="journal-from">De</label>
              <input
                id="journal-from"
                onChange={(event) => {
                  setCustomFrom(event.target.value);
                }}
                type="date"
                value={customFrom}
              />
              <label htmlFor="journal-to">Até (inclusive)</label>
              <input
                id="journal-to"
                onChange={(event) => {
                  setCustomTo(event.target.value);
                }}
                type="date"
                value={customTo}
              />
              <button onClick={applyCustomPeriod} type="button">
                Aplicar período
              </button>
            </div>
          ) : (
            <div className="journal-row">
              <button
                disabled={month === null}
                onClick={() => {
                  if (month !== null) setMonth(shiftMonth(month, -1));
                }}
                type="button"
              >
                Mês anterior
              </button>
              <label htmlFor="journal-month">Mês</label>
              <input
                id="journal-month"
                onChange={(event) => {
                  setMonth(event.target.value);
                }}
                type="month"
                value={month ?? ''}
              />
              <button
                disabled={month === null}
                onClick={() => {
                  if (month !== null) setMonth(shiftMonth(month, 1));
                }}
                type="button"
              >
                Próximo mês
              </button>
            </div>
          )}
          {periodError !== null && (
            <p className="form-message error" role="alert">
              {periodError}
            </p>
          )}
        </fieldset>
        <div className="journal-row">
          <label htmlFor="journal-kind">Tipo</label>
          <select
            id="journal-kind"
            onChange={(event) => {
              const value = event.target.value;
              change({
                ...filters,
                kind: value === 'income' || value === 'expense' ? value : null,
              });
            }}
            value={filters.kind ?? ''}
          >
            <option value="">Receitas e despesas</option>
            <option value="income">{kindLabels.income}</option>
            <option value="expense">{kindLabels.expense}</option>
          </select>
          {FLAG_FILTERS.map((key: FlagFilter) => (
            <span className="journal-field" key={key}>
              <label htmlFor={`journal-${key}`}>{flagLabels[key].name}</label>
              <select
                id={`journal-${key}`}
                onChange={(event) => {
                  const value = event.target.value;
                  change({
                    ...filters,
                    flags: {
                      ...filters.flags,
                      [key]:
                        value === 'true' || value === 'false' ? value : null,
                    },
                  });
                }}
                value={filters.flags[key] ?? ''}
              >
                <option value="">Indiferente</option>
                <option value="true">{flagLabels[key].yes}</option>
                <option value="false">{flagLabels[key].no}</option>
              </select>
            </span>
          ))}
        </div>
        <div className="journal-options">
          {ID_FILTERS.map((key) => {
            const selected = filters.ids[key];
            return (
              <details key={key}>
                <summary>
                  {optionPlurals[key]}
                  {selected.length > 0 &&
                    ` (${String(selected.length)} ${selected.length === 1 ? 'selecionada' : 'selecionadas'})`}
                </summary>
                {lookups.status === 'loading' && <p>Carregando opções…</p>}
                {lookups.status === 'failed' && (
                  <p>Não foi possível carregar as opções.</p>
                )}
                {lookups.status === 'ready' &&
                  (lookups.options[key].length === 0 ? (
                    <p>Nenhuma opção cadastrada.</p>
                  ) : (
                    <fieldset>
                      <legend>{optionPlurals[key]}</legend>
                      {lookups.options[key].map((option) => (
                        <label
                          className={option.depth > 0 ? 'journal-child' : ''}
                          key={option.id}
                        >
                          <input
                            checked={selected.includes(option.id)}
                            onChange={() => {
                              change(toggleId(filters, key, option.id));
                            }}
                            type="checkbox"
                          />{' '}
                          {option.name}
                        </label>
                      ))}
                    </fieldset>
                  ))}
              </details>
            );
          })}
        </div>
        <div className="journal-row">
          <label>
            <input
              checked={filters.trashed}
              onChange={(event) => {
                change({ ...filters, trashed: event.target.checked });
              }}
              type="checkbox"
            />{' '}
            Ver lixeira
          </label>
          <span className="account-note">
            Com esta opção, a lista mostra somente as movimentações na lixeira.
          </span>
        </div>
        <div className="journal-row">
          <label htmlFor="journal-sort">Ordenar por</label>
          <select
            id="journal-sort"
            onChange={(event) => {
              change({
                ...filters,
                sort: event.target.value === 'amount' ? 'amount' : 'date',
              });
            }}
            value={filters.sort}
          >
            <option value="date">{sortLabels.date}</option>
            <option value="amount">{sortLabels.amount}</option>
          </select>
          <label htmlFor="journal-direction">Ordem</label>
          <select
            id="journal-direction"
            onChange={(event) => {
              change({
                ...filters,
                direction: event.target.value === 'desc' ? 'desc' : 'asc',
              });
            }}
            value={filters.direction}
          >
            <option value="asc">{directionLabels.asc}</option>
            <option value="desc">{directionLabels.desc}</option>
          </select>
        </div>
      </section>
      <div
        aria-label="Filtros aplicados"
        className="filter-chips"
        ref={chipsRef}
        role="region"
        tabIndex={-1}
      >
        <p>
          Período:{' '}
          <strong>
            {filters.from === null ? 'carregando…' : periodLabel(filters)}
          </strong>
        </p>
        {chips.length > 0 && (
          <>
            <ul>
              {chips.map((chip) => (
                <li key={chip.key}>
                  <span>{chip.label}</span>
                  <button
                    aria-label={`Remover filtro ${chip.label}`}
                    onClick={() => {
                      removeChip(chip.remove(filters));
                    }}
                    type="button"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
            <button
              onClick={() => {
                removeChip(clearFilters(filters));
              }}
              type="button"
            >
              Limpar filtros
            </button>
          </>
        )}
      </div>
      <p aria-live="polite" className="account-note" role="status">
        {listing.kind === 'ready'
          ? countMessage(listing.items.length, matching, filters.trashed)
          : listing.kind === 'loading' && filters.from !== null
            ? 'Carregando movimentações…'
            : ''}
      </p>
      {profileFailure !== null && (
        <div ref={failureRef} role="alert" tabIndex={-1}>
          <p>
            {failureCopy[profileFailure]}{' '}
            {profileFailure === 'unauthorized' && (
              <Link href="/entrar">Entrar</Link>
            )}
          </p>
        </div>
      )}
      {listing.kind === 'failed' && (
        <div ref={failureRef} role="alert" tabIndex={-1}>
          <p>
            {failureCopy[listing.failure]}{' '}
            {listing.failure === 'unauthorized' ? (
              <Link href="/entrar">Entrar</Link>
            ) : (
              <button
                onClick={() => {
                  void load(filters);
                }}
                type="button"
              >
                Tentar novamente
              </button>
            )}
          </p>
        </div>
      )}
      {listing.kind === 'ready' && (
        <>
          <section aria-label="Totais da seleção" className="temporal-totals">
            <h2>Totais da seleção</h2>
            {listing.totals.length === 0 ? (
              <p>Sem valores na seleção.</p>
            ) : (
              <ul>
                {totalLines(listing.totals).map((line) => (
                  <li key={line.currencyCode}>
                    <strong>{line.currencyCode}</strong>
                    <span>Entradas: {line.inflow}</span>
                    <span>Saídas: {line.outflow}</span>
                    <span>Saldo: {line.net}</span>
                    <span>
                      {line.count === 1
                        ? '1 movimentação'
                        : `${String(line.count)} movimentações`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="account-note">
              Cada moeda tem seu próprio total; moedas diferentes nunca são
              somadas.
            </p>
          </section>
          {listing.items.length === 0 ? (
            <div className="journal-empty">
              <p>Nenhuma movimentação corresponde a esta seleção.</p>
              {hasActiveFilters(filters) && (
                <button
                  onClick={() => {
                    removeChip(clearFilters(filters));
                  }}
                  type="button"
                >
                  Limpar filtros
                </button>
              )}
            </div>
          ) : (
            <section aria-label="Movimentações" className="temporal-days">
              <ol className="journal-items">
                {listing.items.map((item) => {
                  const description = item.description?.trim() ?? '';
                  const label =
                    description !== ''
                      ? description
                      : item.kind === 'income'
                        ? 'Receita'
                        : 'Despesa';
                  return (
                    <li
                      id={`journal-item-${item.id}`}
                      key={item.id}
                      tabIndex={-1}
                    >
                      <span>
                        {formatCivilDate(item.civilDate)}{' '}
                        {timeLabel(item.occurredAt, item.timeZone)}
                      </span>
                      <span>
                        {label}
                        {itemBadges(item).map((badge) => (
                          <span className="forecast-entry-badge" key={badge}>
                            {badge}
                          </span>
                        ))}
                      </span>
                      <span className="account-note">
                        {names.accountId.get(item.accountId.toLowerCase()) ??
                          'Conta'}
                        {item.counterpartyName !== null &&
                          ` · ${item.counterpartyName}`}
                      </span>
                      <strong>
                        {item.kind === 'income' ? '+' : '−'}{' '}
                        {formatAmount(
                          item.amount,
                          item.currencyCode,
                          item.currencyMinorUnitScale,
                        )}
                      </strong>
                    </li>
                  );
                })}
              </ol>
            </section>
          )}
          {listing.nextCursor !== null && (
            <div className="account-actions">
              <button
                disabled={more === 'loading'}
                onClick={() => void loadMore()}
                type="button"
              >
                {more === 'loading' ? 'Carregando…' : 'Carregar mais'}
              </button>
            </div>
          )}
          {more !== 'idle' && more !== 'loading' && (
            <p role="alert">
              {failureCopy[more]} Use “Carregar mais” para tentar novamente.
            </p>
          )}
        </>
      )}
    </>
  );
}

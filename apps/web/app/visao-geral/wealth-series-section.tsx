'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import {
  loadAccountAndCategoryOptions,
  type FilterOption,
} from '../movimentacoes/filter-options';
import { addDays } from '../movimentacoes/journal-filters';

import {
  CHART,
  chartLayout,
  PLOT_BOTTOM,
  type Point,
} from './series-chart-layout';
import {
  chartSummary,
  currencyLabels,
  currentView,
  defaultPeriodIn,
  formatMoney,
  granularityLabels,
  inclusivePeriod,
  isWealthSeries,
  PERIOD_INVALID,
  periodLabel,
  POSITION_UNAVAILABLE,
  positionText,
  SERIES_ID_FILTERS,
  seriesQuery,
  seriesValidation,
  toggleSeriesId,
  type Granularity,
  type SeriesCurrency,
  type SeriesFilters,
  type SeriesIdFilter,
  type WealthSeriesView,
} from './wealth-series';

type Failure = 'unauthorized' | 'invalid' | 'unavailable';
type Result =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'failed'; failure: Failure }>
  | Readonly<{ kind: 'ready'; query: string; view: WealthSeriesView }>;
type Lookups =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed' }>
  | Readonly<{
      status: 'ready';
      options: Readonly<Record<SeriesIdFilter, readonly FilterOption[]>>;
    }>;

const failureCopy: Readonly<Record<Failure, string>> = {
  unauthorized: 'Sua sessão expirou. Entre novamente para consultar.',
  invalid:
    'O período ou os filtros não foram aceitos. Revise a seleção e tente novamente.',
  unavailable: 'Não foi possível carregar a evolução mensal e anual.',
};

const filterLabels: Readonly<Record<SeriesIdFilter, string>> = {
  accountId: 'Contas',
  categoryId: 'Categorias',
};

/** Colors keep at least 3:1 against white; shapes and dashes tell series apart. */
const COLORS = {
  income: '#176a61',
  expense: '#a1321f',
  balance: '#1d4f91',
  position: '#6b3fa0',
  grid: '#c9d8d5',
  axis: '#38595a',
} as const;

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, '');
}

function diamond({ x, y }: Point, size = 6): string {
  return `M ${String(x)} ${String(y - size)} L ${String(x + size)} ${String(y)} L ${String(x)} ${String(y + size)} L ${String(x - size)} ${String(y)} Z`;
}

function HatchPattern({ id }: Readonly<{ id: string }>): ReactNode {
  return (
    <pattern
      height="6"
      id={id}
      patternTransform="rotate(45)"
      patternUnits="userSpaceOnUse"
      width="6"
    >
      <rect fill="#fff" height="6" width="6" />
      <rect fill={COLORS.expense} height="6" width="3" />
    </pattern>
  );
}

function Legend({ hatchId }: Readonly<{ hatchId: string }>): ReactNode {
  const swatch = (child: ReactNode): ReactNode => (
    <svg
      aria-hidden="true"
      focusable="false"
      height="16"
      viewBox="0 0 28 16"
      width="28"
    >
      {child}
    </svg>
  );
  return (
    <ul aria-label="Legenda do gráfico" className="series-legend">
      <li>
        {swatch(
          <rect fill={COLORS.income} height="12" width="14" x="7" y="2" />,
        )}
        Receitas (barra cheia)
      </li>
      <li>
        {swatch(
          <rect
            fill={`url(#${hatchId})`}
            height="12"
            stroke={COLORS.expense}
            width="14"
            x="7"
            y="2"
          />,
        )}
        Gastos (barra listrada)
      </li>
      <li>
        {swatch(
          <line
            stroke={COLORS.balance}
            strokeDasharray="6 3"
            strokeWidth="3"
            x1="1"
            x2="27"
            y1="8"
            y2="8"
          />,
        )}
        Saldo (linha tracejada)
      </li>
      <li>
        {swatch(<path d={diamond({ x: 14, y: 8 })} fill={COLORS.position} />)}
        Posição investida (losango cheio)
      </li>
      <li>
        {swatch(
          <path
            d={diamond({ x: 14, y: 8 })}
            fill="#fff"
            stroke={COLORS.position}
            strokeDasharray="2 2"
            strokeWidth="2"
          />,
        )}
        Posição histórica indisponível (losango vazado no rodapé, sem valor
        desenhado)
      </li>
    </ul>
  );
}

function SeriesChart({
  currency,
  granularity,
  label,
  baseId,
}: Readonly<{
  currency: SeriesCurrency;
  granularity: Granularity;
  label: string;
  baseId: string;
}>): ReactNode {
  const layout = chartLayout(currency);
  const hatchId = `${baseId}-hatch`;
  const noteId = `${baseId}-note`;
  return (
    <figure className="series-figure">
      <svg
        aria-describedby={noteId}
        aria-label={chartSummary(currency, granularity, label)}
        className="series-chart"
        role="img"
        viewBox={`0 0 ${String(CHART.width)} ${String(CHART.height)}`}
      >
        <defs>
          <HatchPattern id={hatchId} />
        </defs>
        {layout.ticks.map((tick) => (
          <g key={tick.label}>
            <line
              stroke={COLORS.grid}
              x1={CHART.left}
              x2={CHART.width - CHART.right}
              y1={tick.y}
              y2={tick.y}
            />
            <text
              dominantBaseline="middle"
              fill={COLORS.axis}
              fontSize="11"
              textAnchor="end"
              x={CHART.left - 6}
              y={tick.y}
            >
              {tick.label}
            </text>
          </g>
        ))}
        <line
          stroke={COLORS.axis}
          x1={CHART.left}
          x2={CHART.width - CHART.right}
          y1={layout.zeroY}
          y2={layout.zeroY}
        />
        {layout.xLabels.map((label) => (
          <text
            fill={COLORS.axis}
            fontSize="11"
            key={`${String(label.x)}-${label.label}`}
            textAnchor="middle"
            x={label.x}
            y={PLOT_BOTTOM + 18}
          >
            {label.label}
          </text>
        ))}
        {layout.income.map((bar, index) => (
          <rect fill={COLORS.income} key={`income-${String(index)}`} {...bar} />
        ))}
        {layout.expense.map((bar, index) => (
          <rect
            fill={`url(#${hatchId})`}
            key={`expense-${String(index)}`}
            stroke={COLORS.expense}
            strokeWidth="1"
            {...bar}
          />
        ))}
        <polyline
          fill="none"
          points={layout.balance
            .map((point) => `${String(point.x)},${String(point.y)}`)
            .join(' ')}
          stroke={COLORS.balance}
          strokeDasharray="8 4"
          strokeLinejoin="round"
          strokeWidth="3"
        />
        {layout.position.map((point) => (
          <path
            d={diamond(point)}
            fill={COLORS.position}
            key={`position-${String(point.x)}`}
            stroke="#fff"
            strokeWidth="1"
          />
        ))}
        {layout.unavailable.map((point) => (
          <path
            d={diamond(point)}
            fill="#fff"
            key={`unavailable-${String(point.x)}`}
            stroke={COLORS.position}
            strokeDasharray="2 2"
            strokeWidth="2"
          />
        ))}
      </svg>
      <figcaption>
        <Legend hatchId={hatchId} />
        <p className="account-note" id={noteId}>
          Os valores exatos estão na tabela a seguir.
        </p>
      </figcaption>
    </figure>
  );
}

function SeriesTable({
  currency,
  granularity,
  label,
  tableId,
}: Readonly<{
  currency: SeriesCurrency;
  granularity: Granularity;
  label: string;
  tableId: string;
}>): ReactNode {
  const captionId = `${tableId}-caption`;
  return (
    <div
      aria-labelledby={captionId}
      className="series-table"
      role="region"
      tabIndex={0}
    >
      <table id={tableId}>
        <caption id={captionId}>
          Valores {granularity === 'month' ? 'mensais' : 'anuais'} em {label}
        </caption>
        <thead>
          <tr>
            <th scope="col">Período</th>
            <th scope="col">Receitas</th>
            <th scope="col">Gastos</th>
            <th scope="col">Resultado</th>
            <th scope="col">Saldo</th>
            <th scope="col">Aportes</th>
            <th scope="col">Resgates</th>
            <th scope="col">Posição investida</th>
          </tr>
        </thead>
        <tbody>
          {currency.buckets.map((bucket) => (
            <tr key={bucket.period}>
              <th scope="row">{periodLabel(bucket)}</th>
              <td>{formatMoney(bucket.income, currency)}</td>
              <td>{formatMoney(bucket.expense, currency)}</td>
              <td>{formatMoney(bucket.net, currency)}</td>
              <td>{formatMoney(bucket.balance, currency)}</td>
              <td>{formatMoney(bucket.investmentContributions, currency)}</td>
              <td>{formatMoney(bucket.investmentRedemptions, currency)}</td>
              <td>{positionText(bucket, currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Monthly and yearly evolution (US-067, RF-066, RNF-043): one chart and one
 * equivalent table per currency, filters kept in the page URL.
 */
export function WealthSeries({
  initialFilters,
}: Readonly<{ initialFilters: SeriesFilters }>): ReactNode {
  const baseId = safeId(useId());
  const [filters, setFilters] = useState<SeriesFilters>(initialFilters);
  const [draftFrom, setDraftFrom] = useState(initialFilters.from ?? '');
  const [draftTo, setDraftTo] = useState(
    initialFilters.to === null ? '' : addDays(initialFilters.to, -1),
  );
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [result, setResult] = useState<Result>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [lookups, setLookups] = useState<Lookups>({ status: 'loading' });
  const failureRef = useRef<HTMLDivElement>(null);

  // Default: the last twelve months in the holder's time zone.
  useEffect(() => {
    if (initialFilters.from !== null) return;
    const abort = new AbortController();
    async function initialize(): Promise<void> {
      let timeZone: string | null = null;
      try {
        const response = await fetch('/api/users/me/profile', {
          cache: 'no-store',
          signal: abort.signal,
        });
        const profile: unknown = response.ok ? await response.json() : null;
        if (isRecord(profile) && typeof profile.timeZone === 'string')
          timeZone = profile.timeZone;
      } catch {
        if (abort.signal.aborted) return;
      }
      const period = defaultPeriodIn(timeZone);
      if (period === null) {
        setResult({ kind: 'failed', failure: 'unavailable' });
        return;
      }
      setFilters((current) =>
        current.from === null ? { ...current, ...period } : current,
      );
      setDraftFrom(period.from);
      setDraftTo(addDays(period.to, -1));
    }
    void initialize();
    return () => {
      abort.abort();
    };
  }, [initialFilters.from]);

  useEffect(() => {
    const abort = new AbortController();
    loadAccountAndCategoryOptions(abort.signal)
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

  const validation = seriesValidation(filters);
  const query = seriesQuery(filters);

  useEffect(() => {
    const built = seriesQuery(filters);
    if (built === null) return;
    const requested: string = built;
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}?${requested}`,
    );
    if (seriesValidation(filters) !== null) return;
    const abort = new AbortController();
    async function load(): Promise<void> {
      setResult({ kind: 'loading' });
      try {
        const response = await fetch(`/api/wealth/series?${requested}`, {
          cache: 'no-store',
          signal: abort.signal,
        });
        abort.signal.throwIfAborted();
        if (response.status === 401) {
          setResult({ kind: 'failed', failure: 'unauthorized' });
          return;
        }
        if (response.status === 400) {
          setResult({ kind: 'failed', failure: 'invalid' });
          return;
        }
        const data: unknown = response.ok ? await response.json() : null;
        abort.signal.throwIfAborted();
        setResult(
          isWealthSeries(data)
            ? { kind: 'ready', query: requested, view: data }
            : { kind: 'failed', failure: 'unavailable' },
        );
      } catch {
        if (!abort.signal.aborted)
          setResult({ kind: 'failed', failure: 'unavailable' });
      }
    }
    void load();
    return () => {
      abort.abort();
    };
  }, [filters, attempt]);

  useEffect(() => {
    if (result.kind === 'failed') failureRef.current?.focus();
  }, [result]);

  function applyPeriod(): void {
    const period = inclusivePeriod(draftFrom, draftTo);
    if (period === null) {
      setPeriodError(PERIOD_INVALID);
      return;
    }
    setPeriodError(null);
    setFilters({ ...filters, ...period });
  }

  const hasIds = SERIES_ID_FILTERS.some((key) => filters.ids[key].length > 0);
  const ready =
    result.kind === 'ready' && validation === null
      ? currentView(result, query)
      : null;
  // A ready result for other filters stays hidden until its reload starts.
  const loading =
    validation === null &&
    (result.kind === 'loading' || (result.kind === 'ready' && ready === null));

  const labels = ready === null ? [] : currencyLabels(ready.series);

  return (
    <div className="series-section">
      <section aria-label="Filtros da evolução" className="journal-filters">
        <fieldset>
          <legend>Agrupamento</legend>
          <div className="journal-row">
            {(['month', 'year'] as const).map((value) => (
              <label key={value}>
                <input
                  checked={filters.granularity === value}
                  name={`${baseId}-granularity`}
                  onChange={() => {
                    setFilters({ ...filters, granularity: value });
                  }}
                  type="radio"
                />{' '}
                {granularityLabels[value]}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>Período</legend>
          <div className="journal-row">
            <label htmlFor={`${baseId}-from`}>De</label>
            <input
              id={`${baseId}-from`}
              onChange={(event) => {
                setDraftFrom(event.target.value);
              }}
              type="date"
              value={draftFrom}
            />
            <label htmlFor={`${baseId}-to`}>Até (inclusive)</label>
            <input
              id={`${baseId}-to`}
              onChange={(event) => {
                setDraftTo(event.target.value);
              }}
              type="date"
              value={draftTo}
            />
            <button onClick={applyPeriod} type="button">
              Aplicar período
            </button>
          </div>
          <p className="account-note">
            Até 36 meses na visão mensal ou 20 anos na visão anual.
          </p>
          {periodError !== null && (
            <p className="form-message error" role="alert">
              {periodError}
            </p>
          )}
        </fieldset>
        <div className="journal-options">
          {SERIES_ID_FILTERS.map((key) => {
            const selected = filters.ids[key];
            return (
              <details key={key}>
                <summary>
                  {filterLabels[key]}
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
                      <legend>{filterLabels[key]}</legend>
                      {lookups.options[key].map((option) => (
                        <label
                          className={option.depth > 0 ? 'journal-child' : ''}
                          key={option.id}
                        >
                          <input
                            checked={selected.includes(option.id)}
                            onChange={() => {
                              setFilters(
                                toggleSeriesId(filters, key, option.id),
                              );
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
        {hasIds && (
          <div className="journal-row">
            <button
              onClick={() => {
                setFilters({
                  ...filters,
                  ids: { accountId: [], categoryId: [] },
                });
              }}
              type="button"
            >
              Limpar contas e categorias
            </button>
          </div>
        )}
      </section>
      <p className="account-note">
        Gastos incluem pagamentos de fatura de cartão e o lado em conta de
        aportes e resgates de investimentos. O saldo segue só o filtro de conta.
        Aportes, resgates e posição investida não seguem os filtros de conta e
        categoria. Cada moeda tem seu próprio gráfico; moedas diferentes nunca
        são somadas.
      </p>
      <p aria-live="polite" className="account-note" role="status">
        {loading
          ? 'Carregando evolução…'
          : ready === null
            ? ''
            : ready.series.length === 0
              ? 'Nenhum valor no período.'
              : `Evolução ${ready.granularity === 'month' ? 'mensal' : 'anual'} carregada em ${String(ready.series.length)} ${ready.series.length === 1 ? 'moeda' : 'moedas'}.`}
      </p>
      {validation !== null && (
        <p className="form-message error" role="alert">
          {validation}
        </p>
      )}
      {validation === null && result.kind === 'failed' && (
        <div ref={failureRef} role="alert" tabIndex={-1}>
          <p>
            {failureCopy[result.failure]}{' '}
            {result.failure === 'unauthorized' ? (
              <Link href="/entrar">Entrar</Link>
            ) : (
              result.failure === 'unavailable' && (
                <button
                  onClick={() => {
                    setAttempt((previous) => previous + 1);
                  }}
                  type="button"
                >
                  Tentar novamente
                </button>
              )
            )}
          </p>
        </div>
      )}
      {ready !== null &&
        (ready.series.length === 0 ? (
          <p className="journal-empty">
            Ainda não há valores para mostrar neste período. Registre contas e
            movimentações ou escolha outro período.
          </p>
        ) : (
          ready.series.map((currency, index) => {
            const id = `${baseId}-${currency.currencyCode}-${String(currency.currencyMinorUnitScale)}`;
            const headingId = `${id}-heading`;
            const label = labels[index] ?? currency.currencyCode;
            return (
              <section
                aria-labelledby={headingId}
                className="series-currency"
                key={id}
              >
                <h3 id={headingId}>{label}</h3>
                <SeriesChart
                  baseId={id}
                  currency={currency}
                  granularity={ready.granularity}
                  label={label}
                />
                {currency.buckets.some(
                  (bucket) => bucket.positionUnavailable,
                ) && (
                  <p className="account-note">
                    “{POSITION_UNAVAILABLE}”: não há valor informado do
                    investimento até o fim do período, então nenhum valor é
                    desenhado.
                  </p>
                )}
                <SeriesTable
                  currency={currency}
                  granularity={ready.granularity}
                  label={label}
                  tableId={`${id}-table`}
                />
              </section>
            );
          })
        ))}
    </div>
  );
}

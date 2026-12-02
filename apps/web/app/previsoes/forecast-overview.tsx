'use client';

import Link from 'next/link';
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  dayBefore,
  forecastErrorMessage,
  formatTotals,
  groupByMonth,
  isForecastView,
  mandatoryText,
  monthLabel,
  monthWindow,
  nextMonthStart,
  occurrenceDateText,
  sourceText,
  windowMonths,
  type ForecastView,
  type MonthGroup,
} from './forecast-presentation';
import { RealizationForm, type Recorded } from './realization-form';
import { realizationPrefix } from './realization-presentation';
import {
  formatAmount,
  formatCivilDate,
  localToday,
} from './recorrencias/recurrence-presentation';

type Bounds = Readonly<{ today: string; horizonEnd: string }>;
type Selection = number | 'horizon';
type Period = Readonly<{ from: string; to: string }>;
type Load =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'ready'; view: ForecastView }>
  | Readonly<{ status: 'error'; text: string; unauthorized: boolean }>;
type Realizing = Readonly<{
  /** Occurrence whose "Registrar que aconteceu" form is open. */
  openId: string | null;
  open: (occurrenceId: string) => void;
  close: (occurrenceId: string) => void;
  recorded: (recorded: Recorded) => void;
  reload: () => void;
}>;
type Fetched =
  | Readonly<{ ok: true; view: ForecastView }>
  | Readonly<{ ok: false; status: number; code: unknown }>;

const ESTIMATE = 'Previsto — não altera seu saldo';

async function readForecast(query: string): Promise<Fetched> {
  try {
    const response = await fetch(`/api/forecast/occurrences${query}`, {
      cache: 'no-store',
    });
    const data: unknown = await response.json().catch(() => null);
    if (response.ok && isForecastView(data)) return { ok: true, view: data };
    const code =
      typeof data === 'object' && data !== null
        ? (data as Record<string, unknown>).code
        : undefined;
    return { code, ok: false, status: response.ok ? 503 : response.status };
  } catch {
    return { code: undefined, ok: false, status: 503 };
  }
}

function failure(result: Readonly<{ status: number; code: unknown }>): Load {
  return {
    status: 'error',
    text: forecastErrorMessage(result.status, result.code),
    unauthorized: result.status === 401,
  };
}

function periodOf(selection: Selection, bounds: Bounds): Period {
  if (selection === 'horizon')
    return { from: bounds.today, to: bounds.horizonEnd };
  const month =
    windowMonths(bounds.today, bounds.horizonEnd)[selection] ??
    bounds.today.slice(0, 7);
  return monthWindow(month, bounds.today, bounds.horizonEnd);
}

/**
 * Projected occurrences (US-060). Everything here is an estimate computed on
 * read: it never changes a balance and never pays or receives anything.
 */
export function ForecastOverview(): ReactNode {
  const [bounds, setBounds] = useState<Bounds | null>(null);
  const [selection, setSelection] = useState<Selection>(0);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef(0);
  // Id of the element to focus after the next render.
  const pendingFocus = useRef<string | null>(null);

  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  const show = useCallback(async (period: Period): Promise<void> => {
    request.current += 1;
    const current = request.current;
    setLoad({ status: 'loading' });
    const result = await readForecast(`?from=${period.from}&to=${period.to}`);
    if (current !== request.current) return;
    setLoad(
      result.ok ? { status: 'ready', view: result.view } : failure(result),
    );
  }, []);

  // The API knows "today" in the holder's zone: the first read, without
  // `from`, gives today and the horizon; month windows come from them.
  const discover = useCallback(async (): Promise<void> => {
    request.current += 1;
    const current = request.current;
    setLoad({ status: 'loading' });
    const firstTo = nextMonthStart(localToday());
    let result = await readForecast(`?to=${firstTo}`);
    if (
      !result.ok &&
      result.status === 422 &&
      result.code === 'UNPROCESSABLE_REQUEST'
    )
      // The browser may still be in the previous month of the holder's zone.
      result = await readForecast(`?to=${nextMonthStart(firstTo)}`);
    if (current !== request.current) return;
    if (!result.ok) {
      setLoad(failure(result));
      return;
    }
    const found = {
      horizonEnd: result.view.horizonEnd,
      today: result.view.from,
    };
    setBounds(found);
    setSelection(0);
    const first = periodOf(0, found);
    if (first.from === result.view.from && first.to === result.view.to)
      setLoad({ status: 'ready', view: result.view });
    else await show(first);
  }, [show]);

  useEffect(() => {
    void discover();
  }, [discover]);

  function select(next: Selection): void {
    if (bounds === null) return;
    setSelection(next);
    setOpenId(null);
    setNotice(null);
    void show(periodOf(next, bounds));
  }

  const refresh = useCallback(async (): Promise<void> => {
    setOpenId(null);
    if (bounds === null) await discover();
    else await show(periodOf(selection, bounds));
  }, [bounds, discover, selection, show]);

  const realizing: Realizing = {
    close: (occurrenceId) => {
      setOpenId(null);
      pendingFocus.current = `${realizationPrefix(occurrenceId)}-open`;
    },
    open: (occurrenceId) => {
      setNotice(null);
      setOpenId(occurrenceId);
    },
    openId,
    recorded: ({ text }) => {
      // The occurrence leaves the projection: reread it and announce why.
      setNotice(text);
      pendingFocus.current = 'forecast-notice';
      void refresh();
    },
    reload: () => {
      setNotice(null);
      void refresh();
    },
  };

  const months =
    bounds === null ? [] : windowMonths(bounds.today, bounds.horizonEnd);
  const period = bounds === null ? null : periodOf(selection, bounds);
  const periodTitle =
    selection === 'horizon'
      ? 'Próximos 12 meses'
      : period === null
        ? 'Mês atual'
        : monthLabel(period.from);

  return (
    <div className="site-shell forecast-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/contas">Contas</Link>
        <Link href="/investimentos">Investimentos</Link>
        <Link href="/previsoes/recorrencias">Recorrências</Link>
        <Link href="/previsoes/eventos">Eventos futuros</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main
        className="accounts-page forecast-page"
        id="main-content"
        tabIndex={-1}
      >
        <nav aria-label="Trilha de navegação">
          <span className="section-label">Previsões</span>
        </nav>
        <div className="accounts-heading">
          <div>
            <h1>Previsões</h1>
            <p>
              Ocorrências previstas a partir das suas recorrências e dos seus
              eventos futuros com data, de hoje até 12 meses à frente. A Seshat
              apenas registra: nada aqui paga, recebe ou entra no saldo das
              contas. Quando algo previsto já aconteceu fora da Seshat, use
              “Registrar que aconteceu” para lançá-lo na conta.
            </p>
          </div>
          <div className="account-actions">
            <Link href="/previsoes/recorrencias">Gerenciar recorrências</Link>
            <Link href="/previsoes/eventos">Gerenciar eventos futuros</Link>
          </div>
        </div>
        <p className="form-message warning" role="note">
          {ESTIMATE}
        </p>
        <div
          aria-label="Período da previsão"
          className="account-filters"
          role="group"
        >
          <button
            aria-pressed={selection !== 'horizon'}
            className={selection !== 'horizon' ? 'selected' : ''}
            disabled={bounds === null}
            onClick={() => {
              select(0);
            }}
            type="button"
          >
            Por mês
          </button>
          <button
            aria-pressed={selection === 'horizon'}
            className={selection === 'horizon' ? 'selected' : ''}
            disabled={bounds === null}
            onClick={() => {
              select('horizon');
            }}
            type="button"
          >
            12 meses
          </button>
        </div>
        <section aria-labelledby="forecast-period-title">
          <h2 id="forecast-period-title">{periodTitle}</h2>
          {period !== null && (
            <p>
              De {formatCivilDate(period.from)} a{' '}
              {formatCivilDate(dayBefore(period.to))} (estimativa).
            </p>
          )}
          {selection !== 'horizon' && (
            <div
              aria-label="Navegar entre meses"
              className="account-actions"
              role="group"
            >
              <button
                disabled={bounds === null || selection === 0}
                onClick={() => {
                  if (typeof selection === 'number') select(selection - 1);
                }}
                type="button"
              >
                Mês anterior
              </button>
              <button
                disabled={
                  bounds === null ||
                  typeof selection !== 'number' ||
                  selection >= months.length - 1
                }
                onClick={() => {
                  if (typeof selection === 'number') select(selection + 1);
                }}
                type="button"
              >
                Próximo mês
              </button>
            </div>
          )}
          {notice !== null && (
            <p
              className="form-message"
              id="forecast-notice"
              role="status"
              tabIndex={-1}
            >
              {notice}
            </p>
          )}
          {load.status === 'loading' && (
            <p role="status">Carregando previsão…</p>
          )}
          {load.status === 'error' && (
            <p className="form-message error" role="alert">
              {load.text}{' '}
              {load.unauthorized ? (
                <Link href="/entrar">Entrar novamente</Link>
              ) : (
                <button
                  onClick={() => {
                    if (bounds === null) void discover();
                    else void show(periodOf(selection, bounds));
                  }}
                  type="button"
                >
                  Tentar novamente
                </button>
              )}
            </p>
          )}
          {load.status === 'ready' && (
            <ForecastBody
              byMonth={selection === 'horizon'}
              realizing={realizing}
              view={load.view}
            />
          )}
        </section>
      </main>
    </div>
  );
}

function OccurrenceTable({
  group,
  realizing,
}: Readonly<{ group: MonthGroup; realizing: Realizing }>): ReactNode {
  return (
    <div
      aria-label={`Tabela de ocorrências de ${group.label}`}
      className="table-scroll"
      role="region"
      tabIndex={0}
    >
      <table className="stack-table">
        <caption>Ocorrências previstas em {group.label}</caption>
        <thead>
          <tr>
            <th scope="col">Data</th>
            <th scope="col">Origem</th>
            <th scope="col">Tipo</th>
            <th scope="col">Valor</th>
            <th scope="col">Situação</th>
            <th scope="col">Ação</th>
          </tr>
        </thead>
        <tbody>
          {group.occurrences.map((item) => {
            const prefix = realizationPrefix(item.id);
            const open = realizing.openId === item.id;
            return (
              <Fragment key={item.id}>
                <tr>
                  <td data-label="Data">{occurrenceDateText(item)}</td>
                  <td data-label="Origem">
                    {sourceText(item)}
                    {item.counterpartyName === null
                      ? ''
                      : ` · ${item.counterpartyName}`}
                  </td>
                  <td data-label="Tipo">
                    {item.kind === 'income'
                      ? 'Entrada prevista'
                      : 'Saída prevista'}
                  </td>
                  <td data-label="Valor">
                    {formatAmount(item.amount, item.currencyCode)}
                  </td>
                  <td data-label="Situação">
                    Previsto · {mandatoryText(item)}
                  </td>
                  <td data-label="Ação">
                    <button
                      aria-controls={open ? `${prefix}-panel` : undefined}
                      aria-expanded={open}
                      aria-label={`Registrar que aconteceu: ${sourceText(item)} em ${occurrenceDateText(item)}`}
                      className="table-action"
                      disabled={realizing.openId !== null && !open}
                      id={`${prefix}-open`}
                      onClick={() => {
                        if (open) realizing.close(item.id);
                        else realizing.open(item.id);
                      }}
                      type="button"
                    >
                      Registrar que aconteceu
                    </button>
                  </td>
                </tr>
                {open && (
                  <tr className="realization-row">
                    <td colSpan={6} id={`${prefix}-panel`}>
                      <RealizationForm
                        label={sourceText(item)}
                        occurrenceId={item.id}
                        onCancel={() => {
                          realizing.close(item.id);
                        }}
                        onRecorded={realizing.recorded}
                        onReload={realizing.reload}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * In the 12-month view each month gets its own heading; in the monthly view
 * the period heading already names the month, so it is not repeated.
 */
function ForecastBody({
  byMonth,
  realizing,
  view,
}: Readonly<{
  byMonth: boolean;
  realizing: Realizing;
  view: ForecastView;
}>): ReactNode {
  if (view.occurrences.length === 0)
    return (
      <p>
        Nenhuma ocorrência prevista neste período.{' '}
        <Link href="/previsoes/recorrencias">Cadastrar uma recorrência</Link> ou{' '}
        <Link href="/previsoes/eventos">um evento futuro</Link>
      </p>
    );
  const totals = formatTotals(view.totals);
  return (
    <>
      <div
        aria-label="Tabela de totais previstos"
        className="table-scroll"
        role="region"
        tabIndex={0}
      >
        <table className="stack-table">
          <caption>Totais previstos no período, por moeda</caption>
          <thead>
            <tr>
              <th scope="col">Moeda</th>
              <th scope="col">Entradas previstas</th>
              <th scope="col">Saídas previstas</th>
            </tr>
          </thead>
          <tbody>
            {totals.map((line) => (
              <tr key={line.currencyCode}>
                <th data-label="Moeda" scope="row">
                  {line.currencyCode}
                </th>
                <td data-label="Entradas previstas">{line.income}</td>
                <td data-label="Saídas previstas">{line.expense}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {groupByMonth(view.occurrences).map((group) =>
        byMonth ? (
          <section
            aria-labelledby={`forecast-${group.month}`}
            key={group.month}
          >
            <h3 id={`forecast-${group.month}`}>{group.label}</h3>
            <OccurrenceTable group={group} realizing={realizing} />
          </section>
        ) : (
          <OccurrenceTable
            group={group}
            key={group.month}
            realizing={realizing}
          />
        ),
      )}
    </>
  );
}

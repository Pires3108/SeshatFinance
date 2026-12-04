'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';

import { formatBalance } from '../accounts/account-presentation';

import {
  isWealthOverview,
  metricKeys,
  type WealthMetric,
  type WealthMetrics,
  type WealthOverviewView,
} from './wealth-contract';

type State =
  | { kind: 'loading' }
  | { kind: 'unauthorized' }
  | { kind: 'forbidden' }
  | { kind: 'error' }
  | { kind: 'ready'; view: WealthOverviewView };

const definitions = {
  available: {
    label: 'Saldo disponível',
    description: 'Saldo das contas menos o dinheiro guardado.',
  },
  saved: {
    label: 'Dinheiro guardado',
    description: 'Valor reservado dentro das contas.',
  },
  invested: {
    label: 'Saldo investido',
    description: 'Valor atual das posições de investimento.',
  },
  debts: {
    label: 'Dívidas',
    description:
      'Valores em aberto de cartões e empréstimos a pagar, incluindo estimativas contratuais quando aplicáveis.',
  },
  netWorth: {
    label: 'Patrimônio líquido',
    description:
      'Saldo das contas, investimentos e valores de empréstimos a receber, menos as dívidas.',
  },
} satisfies Record<keyof WealthMetrics, { label: string; description: string }>;

const coverageLabels = {
  complete: 'Completa',
  partial: 'Parcial',
  unavailable: 'Indisponível',
} satisfies Record<WealthMetric['coverage'], string>;

const dateTime = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'UTC',
});

function MetricCard({
  metricKey,
  metric,
}: Readonly<{
  metricKey: keyof WealthMetrics;
  metric: WealthMetric;
}>): ReactNode {
  const { label, description } = definitions[metricKey];
  const heading = `metric-${metricKey}`;
  const foreignTotals = metric.nativeTotals.filter(
    (total) => total.conversionStatus !== 'same-currency',
  );
  return (
    <article className="account-card" aria-labelledby={heading}>
      <h3 id={heading}>{label}</h3>
      <p>{description}</p>
      <dl className="account-note">
        <dt>Valor</dt>
        <dd>
          <strong>
            {metric.amount === null
              ? 'Indisponível'
              : formatBalance({
                  amount: metric.amount,
                  currencyCode: metric.currencyCode,
                  currencyMinorUnitScale: 2,
                })}
          </strong>
        </dd>
        <dt>Moeda</dt>
        <dd>{metric.currencyCode}</dd>
        <dt>Data de referência</dt>
        <dd>
          <time dateTime={metric.asOf}>
            {dateTime.format(new Date(metric.asOf))} UTC
          </time>
        </dd>
        <dt>Cobertura</dt>
        <dd>{coverageLabels[metric.coverage]}</dd>
      </dl>
      {metric.missingQuoteCount > 0 && (
        <p>Itens sem cotação: {metric.missingQuoteCount}</p>
      )}
      {metric.missingValuationCount > 0 && (
        <p>Itens sem valor atual: {metric.missingValuationCount}</p>
      )}
      {foreignTotals.length > 0 && (
        <>
          <p id={`${heading}-original-currencies`}>Valores na moeda original</p>
          <ul aria-labelledby={`${heading}-original-currencies`}>
            {foreignTotals.map((total) => (
              <li
                key={`${total.currencyCode}-${String(total.currencyMinorUnitScale)}`}
              >
                {formatBalance(total)}
                {total.conversionStatus === 'unavailable' && ' · Sem cotação'}
              </li>
            ))}
          </ul>
        </>
      )}
      {metric.quotes.length > 0 && (
        <details>
          <summary>
            Cotações usadas em {label.toLocaleLowerCase('pt-BR')}
          </summary>
          <ul>
            {metric.quotes.map((quote) => (
              <li key={`${quote.id}-${String(quote.inverted)}`}>
                {quote.sourceCurrencyCode} → {quote.targetCurrencyCode}:{' '}
                {quote.rate.replace('.', ',')}
                {' · Fonte: '}
                {quote.source}
                {quote.inverted && ' · Aplicada no sentido inverso'}
                {' · '}
                <time dateTime={quote.effectiveAt}>
                  {dateTime.format(new Date(quote.effectiveAt))} UTC
                </time>
              </li>
            ))}
          </ul>
        </details>
      )}
    </article>
  );
}

export function WealthOverview(): ReactNode {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<void> {
      try {
        const response = await fetch('/api/wealth-overview', {
          cache: 'no-store',
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (response.status === 401) {
          setState({ kind: 'unauthorized' });
          return;
        }
        if (response.status === 403) {
          setState({ kind: 'forbidden' });
          return;
        }
        const data: unknown = response.ok ? await response.json() : null;
        if (!controller.signal.aborted) {
          setState(
            isWealthOverview(data)
              ? { kind: 'ready', view: data }
              : { kind: 'error' },
          );
        }
      } catch {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      }
    }
    void load();
    return () => {
      controller.abort();
    };
  }, [attempt]);

  if (state.kind === 'loading')
    return <p role="status">Carregando patrimônio…</p>;
  if (state.kind === 'unauthorized') {
    return (
      <p role="alert">
        Entre para consultar seu patrimônio. <Link href="/entrar">Entrar</Link>
      </p>
    );
  }
  if (state.kind === 'forbidden')
    return <p role="alert">Você não tem acesso a este patrimônio.</p>;
  if (state.kind === 'error') {
    return (
      <>
        <p role="alert">Não foi possível carregar seu patrimônio.</p>
        <p>
          <button
            type="button"
            onClick={() => {
              setState({ kind: 'loading' });
              setAttempt((previous) => previous + 1);
            }}
          >
            Tentar novamente
          </button>
        </p>
      </>
    );
  }
  if (state.view.empty)
    return (
      <p role="status">Ainda não há registros para calcular seu patrimônio.</p>
    );

  return (
    <ul className="account-list wealth-metrics">
      {metricKeys.map((key) => (
        <li key={key}>
          <MetricCard metricKey={key} metric={state.view.metrics[key]} />
        </li>
      ))}
    </ul>
  );
}

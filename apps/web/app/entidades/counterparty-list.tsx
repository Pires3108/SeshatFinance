'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';

import { useHashTarget } from '../../lib/use-hash-target';

import {
  counterpartyStatusLabels,
  counterpartyTypeLabels,
  parseCounterparties,
  type CounterpartySummary,
  type CounterpartyView,
} from './counterparty-contract';

type State =
  | { kind: 'loading' }
  | { kind: 'unauthorized' }
  | { kind: 'error' }
  | { kind: 'ready'; items: readonly CounterpartySummary[] };

/**
 * Read-only list of the owner's counterparties; `#id` lands on one. The trash
 * is shown only on request (`initialView` comes from `?lifecycle=trashed`).
 */
export function CounterpartyList({
  initialView = 'ordinary',
}: {
  initialView?: CounterpartyView;
}): ReactNode {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<CounterpartyView>(initialView);
  useHashTarget(state.kind === 'ready');

  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<void> {
      try {
        const response = await fetch(
          view === 'trashed'
            ? '/api/counterparties?status=eliminated'
            : '/api/counterparties',
          {
            cache: 'no-store',
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          setState({ kind: 'unauthorized' });
          return;
        }
        const items = parseCounterparties(
          response.ok ? await response.json() : null,
          view,
        );
        setState(items === null ? { kind: 'error' } : { kind: 'ready', items });
      } catch {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      }
    }
    void load();
    return () => {
      controller.abort();
    };
  }, [attempt, view]);

  return (
    <>
      <p>
        <label className="search-trash">
          <input
            checked={view === 'trashed'}
            onChange={(event) => {
              setState({ kind: 'loading' });
              setView(event.target.checked ? 'trashed' : 'ordinary');
            }}
            type="checkbox"
          />{' '}
          Mostrar lixeira
        </label>
      </p>
      <CounterpartyListBody
        onRetry={() => {
          setState({ kind: 'loading' });
          setAttempt((previous) => previous + 1);
        }}
        state={state}
        view={view}
      />
    </>
  );
}

function CounterpartyListBody({
  onRetry,
  state,
  view,
}: {
  onRetry: () => void;
  state: State;
  view: CounterpartyView;
}): ReactNode {
  if (state.kind === 'loading')
    return <p role="status">Carregando entidades…</p>;
  if (state.kind === 'unauthorized')
    return (
      <p role="alert">
        Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> para
        consultar suas entidades.
      </p>
    );
  if (state.kind === 'error')
    return (
      <>
        <p role="alert">Não foi possível carregar suas entidades.</p>
        <p>
          <button onClick={onRetry} type="button">
            Tentar novamente
          </button>
        </p>
      </>
    );
  if (state.items.length === 0)
    return (
      <p role="status">
        {view === 'trashed'
          ? 'Nenhuma entidade na lixeira.'
          : 'Nenhuma entidade registrada.'}
      </p>
    );
  return (
    <ul aria-label="Entidades" className="account-list">
      {state.items.map((item) => (
        <li className="account-card" id={item.id} key={item.id} tabIndex={-1}>
          <h2>{item.name}</h2>
          <p>
            {counterpartyTypeLabels[item.type]} ·{' '}
            {counterpartyStatusLabels[item.status]}
          </p>
        </li>
      ))}
    </ul>
  );
}

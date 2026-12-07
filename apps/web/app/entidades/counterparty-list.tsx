'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';

import { useHashTarget } from '../../lib/use-hash-target';

import {
  counterpartyStatusLabels,
  counterpartyTypeLabels,
  parseCounterparties,
  type CounterpartySummary,
} from './counterparty-contract';

type State =
  | { kind: 'loading' }
  | { kind: 'unauthorized' }
  | { kind: 'error' }
  | { kind: 'ready'; items: readonly CounterpartySummary[] };

/** Read-only list of the owner's counterparties; `#id` lands on one. */
export function CounterpartyList(): ReactNode {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useHashTarget(state.kind === 'ready');

  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<void> {
      try {
        const response = await fetch('/api/counterparties', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          setState({ kind: 'unauthorized' });
          return;
        }
        const items = parseCounterparties(
          response.ok ? await response.json() : null,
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
  }, [attempt]);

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
          <button
            onClick={() => {
              setState({ kind: 'loading' });
              setAttempt((previous) => previous + 1);
            }}
            type="button"
          >
            Tentar novamente
          </button>
        </p>
      </>
    );
  if (state.items.length === 0)
    return <p role="status">Nenhuma entidade registrada.</p>;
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

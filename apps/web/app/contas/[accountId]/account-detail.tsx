'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {
  isAccountWithBalance,
  type AccountWithBalance,
} from '../../accounts/account-contract';
import {
  formatBalance,
  lifecycleLabel,
  typeLabel,
} from '../../accounts/account-presentation';
import {
  GoalImpactPanel,
  loadAccountGoalImpact,
  type AccountChange,
} from '../../metas/goal-impact-panel';
import type { GoalView } from '../../metas/goal-presentation';
import { ReservePanel } from './reserve-panel';

type ViewState =
  | 'loading'
  | 'ready'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'unavailable';
const SESSION_RECHECK_MS = 60_000;

export function AccountDetail({ accountId }: { accountId: string }): ReactNode {
  const [state, setState] = useState<ViewState>('loading');
  const [item, setItem] = useState<AccountWithBalance | null>(null);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [impact, setImpact] = useState<Readonly<{
    change: AccountChange;
    goals: readonly GoalView[];
  }> | null>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const resultRef = useRef<HTMLHeadingElement>(null);
  const actionRef = useRef<HTMLButtonElement | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const load = useCallback(async (): Promise<void> => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setState('loading');
    setItem(null);
    try {
      const response = await fetch(
        `/api/accounts/${encodeURIComponent(accountId)}`,
        { cache: 'no-store', signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        setState('unauthorized');
        return;
      }
      if (response.status === 403) {
        setState('forbidden');
        return;
      }
      if (response.status === 404) {
        setState('not-found');
        return;
      }
      if (!response.ok) {
        setState('unavailable');
        return;
      }
      const data: unknown = await response.json();
      if (requestRef.current !== controller) return;
      if (!isAccountWithBalance(data) || data.account.id !== accountId) {
        setState('unavailable');
        return;
      }
      setItem(data);
      setState('ready');
    } catch {
      if (controller.signal.aborted) return;
      setState('unavailable');
    }
  }, [accountId]);

  useEffect(() => {
    void load();
    return () => requestRef.current?.abort();
  }, [load]);
  useEffect(() => {
    const refresh = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const interval = window.setInterval(refresh, SESSION_RECHECK_MS);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.clearInterval(interval);
    };
  }, [load]);
  useEffect(() => {
    if (state !== 'ready' && state !== 'loading') statusRef.current?.focus();
  }, [state]);
  useEffect(() => {
    if (actionError !== '') statusRef.current?.focus();
  }, [actionError]);

  async function change(action: string): Promise<void> {
    if (item === null) return;
    if (action === 'archive' || action === 'move-to-trash') {
      const goals = await loadAccountGoalImpact(accountId);
      if (goals === null) {
        setActionError(
          'Não foi possível verificar as metas desta conta. Tente novamente.',
        );
        return;
      }
      if (goals.length > 0) {
        setActionError('');
        setImpact({ change: action, goals });
        return;
      }
    }
    await apply(action, true);
  }

  async function apply(action: string, ask: boolean): Promise<void> {
    if (item === null) return;
    const questions: Record<string, string> = {
      archive: `Arquivar ${item.account.name}? O histórico e o saldo contábil serão preservados.`,
      unarchive: `Desarquivar ${item.account.name}? A conta voltará a ficar ativa.`,
      'move-to-trash': `Mover ${item.account.name} para a lixeira? Você poderá restaurar o estado anterior.`,
      'restore-from-trash': `Restaurar ${item.account.name} da lixeira? O estado anterior será recuperado.`,
    };
    if (ask && !window.confirm(questions[action] ?? 'Confirmar alteração?'))
      return;
    actionRef.current =
      document.activeElement instanceof HTMLButtonElement
        ? document.activeElement
        : null;
    setBusy(true);
    setActionError('');
    let changed = false;
    try {
      const response = await fetch(`/api/accounts/${accountId}/lifecycle`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (response.status === 401) {
        setItem(null);
        setState('unauthorized');
        return;
      }
      if (response.status === 403) {
        setItem(null);
        setState('forbidden');
        return;
      }
      if (response.status === 404) {
        setItem(null);
        setState('not-found');
        return;
      }
      if (!response.ok) {
        setActionError('Não foi possível alterar a conta. Tente novamente.');
        return;
      }
      await load();
      changed = true;
    } catch {
      setActionError('Não foi possível alterar a conta. Tente novamente.');
    } finally {
      setBusy(false);
      if (changed)
        requestAnimationFrame(() => {
          if (actionRef.current?.isConnected) actionRef.current.focus();
          else (resultRef.current ?? statusRef.current)?.focus();
        });
    }
  }

  return (
    <div className="site-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/contas">Todas as contas</Link>
        <Link href="/pesquisa">Pesquisar</Link>
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <Link href="/contas">← Voltar às contas</Link>
        {state === 'loading' && <p role="status">Carregando conta…</p>}
        {state === 'unauthorized' && (
          <p ref={statusRef} role="alert" tabIndex={-1}>
            Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> para
            consultar esta conta.
          </p>
        )}
        {state === 'forbidden' && (
          <p ref={statusRef} role="alert" tabIndex={-1}>
            Você não tem acesso a esta conta.{' '}
            <Link href="/contas">Voltar às contas</Link>.
          </p>
        )}
        {state === 'not-found' && (
          <p ref={statusRef} role="alert" tabIndex={-1}>
            Conta não encontrada ou indisponível para você.{' '}
            <Link href="/contas">Voltar às contas</Link>.
          </p>
        )}
        {state === 'unavailable' && (
          <p ref={statusRef} role="alert" tabIndex={-1}>
            Não foi possível carregar a conta.{' '}
            <button onClick={() => void load()} type="button">
              Tentar novamente
            </button>
            .
          </p>
        )}
        {actionError !== '' && (
          <p
            className="form-message error"
            ref={statusRef}
            role="alert"
            tabIndex={-1}
          >
            {actionError}
          </p>
        )}
        {state === 'ready' &&
          item !== null &&
          item.account.id === accountId && (
            <article className="account-detail">
              <span className="section-label">Detalhe da conta</span>
              <h1 ref={resultRef} tabIndex={-1}>
                {item.account.name}
              </h1>
              <dl>
                <div>
                  <dt>Tipo</dt>
                  <dd>{typeLabel(item.account)}</dd>
                </div>
                <div>
                  <dt>Estado</dt>
                  <dd>{lifecycleLabel(item.account.lifecycle)}</dd>
                </div>
                <div>
                  <dt>Moeda</dt>
                  <dd>{item.account.currencyCode}</dd>
                </div>
                <div>
                  <dt>Saldo contábil</dt>
                  <dd>{formatBalance(item.balance)}</dd>
                </div>
              </dl>
              <p className="account-note">
                O saldo contábil vem da API e inclui o histórico da conta.
                Arquivar preserva esse histórico.
              </p>
              <p>
                <Link href={`/contas/${accountId}/movimentacoes`}>
                  Consultar receitas e despesas
                </Link>
              </p>
              {item.account.lifecycle !== 'trashed' && (
                <ReservePanel
                  accountId={accountId}
                  editable={item.account.lifecycle === 'active'}
                  key={`${item.balance.amount}:${item.account.lifecycle}`}
                />
              )}
              {impact !== null && (
                <GoalImpactPanel
                  accountId={accountId}
                  accountName={item.account.name}
                  change={impact.change}
                  goals={impact.goals}
                  onCancel={() => {
                    setImpact(null);
                  }}
                  onConfirmed={async () => {
                    const action = impact.change;
                    setImpact(null);
                    await apply(action, false);
                  }}
                />
              )}
              <div className="account-actions">
                {item.account.lifecycle === 'active' && (
                  <button
                    disabled={busy}
                    onClick={() => void change('archive')}
                    type="button"
                  >
                    Arquivar
                  </button>
                )}
                {item.account.lifecycle === 'archived' && (
                  <button
                    disabled={busy}
                    onClick={() => void change('unarchive')}
                    type="button"
                  >
                    Desarquivar
                  </button>
                )}
                {item.account.lifecycle !== 'trashed' && (
                  <button
                    disabled={busy}
                    onClick={() => void change('move-to-trash')}
                    type="button"
                  >
                    Mover para a lixeira
                  </button>
                )}
                {item.account.lifecycle === 'trashed' && (
                  <button
                    disabled={busy}
                    onClick={() => void change('restore-from-trash')}
                    type="button"
                  >
                    Restaurar da lixeira
                  </button>
                )}
              </div>
            </article>
          )}
      </main>
    </div>
  );
}

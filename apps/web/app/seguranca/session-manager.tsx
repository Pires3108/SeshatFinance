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
  closureOutcome,
  deviceLabel,
  formatInstant,
  parseActiveSessions,
  type ActiveSession,
  type ClosureOutcome,
} from './session-contract';

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'unavailable';
/** `others`, `all` or the id of the session being closed. */
type Target = string;
type Message = Readonly<{ kind: 'status' | 'error'; text: string }>;

export function SessionManager(): ReactNode {
  const [state, setState] = useState<LoadState>('loading');
  const [sessions, setSessions] = useState<readonly ActiveSession[]>([]);
  const [pending, setPending] = useState<Target | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // State updates are asynchronous: the ref stops a second click right away.
  const busyRef = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const confirmHeadingRef = useRef<HTMLHeadingElement>(null);
  const closeAllRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async (signal?: AbortSignal): Promise<LoadState> => {
    let next: LoadState = 'unavailable';
    try {
      const response = await fetch('/api/auth/sessions/active', {
        cache: 'no-store',
        ...(signal === undefined ? {} : { signal }),
      });
      if (response.status === 401) next = 'unauthorized';
      else if (response.ok) {
        const list = parseActiveSessions(await response.json());
        if (list !== null && signal?.aborted !== true) {
          setSessions(list);
          next = 'ready';
        }
      }
    } catch {
      next = 'unavailable';
    }
    if (signal?.aborted !== true) setState(next);
    return next;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);

  useEffect(() => {
    if (message !== null) messageRef.current?.focus();
  }, [message]);

  useEffect(() => {
    if (confirming) confirmHeadingRef.current?.focus();
  }, [confirming]);

  function retry(): void {
    setMessage(null);
    setState('loading');
    headingRef.current?.focus();
    void load();
  }

  function cancelCloseAll(): void {
    if (busyRef.current) return;
    setConfirming(false);
    closeAllRef.current?.focus();
  }

  async function close(
    target: Target,
    endsCurrent: boolean,
    success: string,
  ): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(target);
    setMessage(null);
    let outcome: ClosureOutcome;
    try {
      const response = await fetch(`/api/auth/sessions/${target}`, {
        cache: 'no-store',
        method: 'DELETE',
      });
      outcome = closureOutcome(response.status, endsCurrent);
    } catch {
      outcome = 'failed';
    }
    if (outcome === 'signed_out') {
      // A full navigation drops everything this page kept in memory. The
      // controls stay blocked until it happens.
      window.location.replace('/entrar');
      return;
    }
    if (outcome === 'failed') {
      setMessage({
        kind: 'error',
        text: 'Não foi possível encerrar. Tente novamente.',
      });
    } else {
      const refreshed = outcome === 'expired' ? 'unauthorized' : await load();
      if (refreshed === 'unauthorized') {
        setState('unauthorized');
        // The button in use is gone: keep the focus next to the notice.
        headingRef.current?.focus();
      } else if (outcome === 'closed') {
        setMessage({ kind: 'status', text: success });
      } else {
        setMessage({
          kind: 'status',
          text:
            refreshed === 'ready'
              ? 'Essa sessão não está mais ativa. Atualizamos a lista.'
              : 'Essa sessão não está mais ativa.',
        });
      }
    }
    setConfirming(false);
    setPending(null);
    busyRef.current = false;
  }

  const busy = pending !== null;
  const hasOthers = sessions.some((session) => !session.current);

  return (
    <section aria-labelledby="sessions-title" className="session-manager">
      <h2 id="sessions-title" ref={headingRef} tabIndex={-1}>
        Sessões ativas
      </h2>
      {message !== null && (
        <p
          className={
            message.kind === 'error' ? 'form-message error' : 'form-message'
          }
          ref={messageRef}
          role={message.kind === 'error' ? 'alert' : 'status'}
          tabIndex={-1}
        >
          {message.text}
        </p>
      )}
      {state === 'loading' && <p role="status">Carregando sessões…</p>}
      {state === 'unauthorized' && (
        <p role="alert">
          Sua sessão terminou ou foi encerrada.{' '}
          <Link href="/entrar">Entre novamente</Link> para ver suas sessões.
        </p>
      )}
      {state === 'unavailable' && (
        <>
          <p role="alert">Não foi possível carregar suas sessões.</p>
          <p>
            <button onClick={retry} type="button">
              Tentar novamente
            </button>
          </p>
        </>
      )}
      {state === 'ready' && (
        <>
          <p className="account-note">
            Uma sessão termina após 30 minutos sem atividade ou 12 horas depois
            da entrada. Os horários estão no fuso deste aparelho.
          </p>
          {!hasOthers && (
            <p>Somente esta sessão está ativa. Não há outras para encerrar.</p>
          )}
          <ul className="account-list">
            {sessions.map((session, index) => (
              <SessionCard
                busy={busy}
                closing={pending === session.id}
                key={session.id}
                onClose={() => {
                  void close(session.id, session.current, 'Sessão encerrada.');
                }}
                position={`${String(index + 1)} de ${String(sessions.length)}`}
                session={session}
              />
            ))}
          </ul>
          <div className="account-actions">
            {hasOthers && (
              <button
                aria-disabled={busy}
                onClick={() => {
                  void close(
                    'others',
                    false,
                    'As outras sessões foram encerradas.',
                  );
                }}
                type="button"
              >
                {pending === 'others'
                  ? 'Encerrando…'
                  : 'Encerrar as outras sessões'}
              </button>
            )}
            <button
              aria-controls={confirming ? 'close-all-panel' : undefined}
              aria-disabled={busy}
              aria-expanded={confirming}
              onClick={() => {
                if (!busyRef.current) setConfirming(true);
              }}
              ref={closeAllRef}
              type="button"
            >
              Encerrar todas as sessões
            </button>
          </div>
          {confirming && (
            <div
              aria-describedby="close-all-description"
              aria-labelledby="close-all-title"
              className="confirm-panel"
              id="close-all-panel"
              onKeyDown={(event) => {
                if (event.key === 'Escape') cancelCloseAll();
              }}
              role="group"
            >
              <h3 id="close-all-title" ref={confirmHeadingRef} tabIndex={-1}>
                Encerrar todas as sessões?
              </h3>
              <p id="close-all-description">
                Isso também encerra a sessão deste aparelho. Você precisará
                entrar novamente.
              </p>
              <div className="account-actions">
                <button
                  aria-disabled={busy}
                  onClick={() => {
                    void close('all', true, '');
                  }}
                  type="button"
                >
                  {pending === 'all' ? 'Encerrando…' : 'Sim, encerrar todas'}
                </button>
                <button
                  aria-disabled={busy}
                  onClick={cancelCloseAll}
                  type="button"
                >
                  Cancelar
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SessionCard({
  busy,
  closing,
  onClose,
  position,
  session,
}: Readonly<{
  busy: boolean;
  closing: boolean;
  onClose: () => void;
  /** Keeps the button names distinct when device and time are the same. */
  position: string;
  session: ActiveSession;
}>): ReactNode {
  const label = deviceLabel(session);
  const createdAt = formatInstant(session.createdAt);
  const action = closing ? 'Encerrando…' : 'Encerrar';
  return (
    <li className="account-card">
      <h3>
        {label}
        {session.current && (
          <>
            {' '}
            <span className="session-current">Esta sessão</span>
          </>
        )}
      </h3>
      <dl className="session-times">
        <div>
          <dt>Entrada</dt>
          <dd>
            <time dateTime={session.createdAt}>{createdAt}</time>
          </dd>
        </div>
        <div>
          <dt>Última atividade</dt>
          <dd>
            <time dateTime={session.lastSeenAt}>
              {formatInstant(session.lastSeenAt)}
            </time>
          </dd>
        </div>
      </dl>
      {session.current && (
        <p className="field-note">
          Ao encerrar esta sessão, você sai deste aparelho.
        </p>
      )}
      <div className="account-actions">
        <button
          aria-disabled={busy}
          aria-label={`${action} sessão ${position}: ${label}, entrada em ${createdAt}${
            session.current ? ', esta sessão' : ''
          }`}
          onClick={onClose}
          type="button"
        >
          {action}
        </button>
      </div>
    </li>
  );
}

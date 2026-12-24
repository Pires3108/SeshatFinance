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
  notificationTypes,
  parsePreferences,
  sameTypes,
  typeCopy,
  type EnabledTypes,
  type NotificationPreferences,
} from './notification-preferences-contract';

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'unavailable';
type Message = Readonly<{ kind: 'status' | 'error'; text: string }>;

const endpoint = '/api/notification-preferences';

/** Which organizational types create notifications from now on (RN-054). */
export function NotificationPreferencesForm(): ReactNode {
  const [state, setState] = useState<LoadState>('loading');
  const [current, setCurrent] = useState<NotificationPreferences | null>(null);
  const [selected, setSelected] = useState<EnabledTypes | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);

  const apply = useCallback((value: NotificationPreferences): void => {
    setCurrent(value);
    setSelected(value.types);
  }, []);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<LoadState> => {
      let next: LoadState = 'unavailable';
      try {
        const response = await fetch(endpoint, {
          cache: 'no-store',
          ...(signal === undefined ? {} : { signal }),
        });
        if (response.status === 401) next = 'unauthorized';
        else if (response.ok) {
          const preferences = parsePreferences(await response.json());
          if (preferences !== null && signal?.aborted !== true) {
            apply(preferences);
            next = 'ready';
          }
        }
      } catch {
        next = 'unavailable';
      }
      if (signal?.aborted !== true) setState(next);
      return next;
    },
    [apply],
  );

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

  function retry(): void {
    setMessage(null);
    setState('loading');
    headingRef.current?.focus();
    void load();
  }

  async function save(): Promise<void> {
    if (current === null || selected === null || saving) return;
    setSaving(true);
    setMessage(null);
    let status = 0;
    let saved: NotificationPreferences | null = null;
    try {
      const response = await fetch(endpoint, {
        body: JSON.stringify({ types: selected }),
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': `"${String(current.version)}"`,
        },
        method: 'PUT',
      });
      status = response.status;
      if (response.ok) saved = parsePreferences(await response.json());
    } catch {
      saved = null;
    }
    if (saved !== null) {
      apply(saved);
      setMessage({
        kind: 'status',
        text: 'Preferências de notificações salvas.',
      });
    } else if (status === 401) {
      setState('unauthorized');
      headingRef.current?.focus();
    } else if (status === 409) {
      const refreshed = await load();
      if (refreshed === 'ready')
        setMessage({
          kind: 'error',
          text: 'Suas preferências foram alteradas em outra janela. Mostramos os valores atuais: revise e salve de novo.',
        });
      else headingRef.current?.focus();
    } else {
      setMessage({
        kind: 'error',
        text: 'Não foi possível salvar as preferências de notificações. Tente novamente.',
      });
    }
    setSaving(false);
  }

  const unchanged =
    current === null || selected === null || sameTypes(current.types, selected);

  return (
    <section
      aria-labelledby="notification-preferences-title"
      className="form-panel"
    >
      <h2 id="notification-preferences-title" ref={headingRef} tabIndex={-1}>
        Notificações
      </h2>
      <p>
        Escolha o que gera novas notificações na sua{' '}
        <Link href="/notificacoes">central de notificações</Link>.
      </p>
      {state === 'loading' && (
        <p role="status">Carregando preferências de notificações…</p>
      )}
      {state === 'unauthorized' && (
        <p role="alert">
          Sua sessão terminou ou foi encerrada.{' '}
          <Link href="/entrar">Entre novamente</Link> para ver suas
          preferências.
        </p>
      )}
      {state === 'unavailable' && (
        <>
          <p role="alert">
            Não foi possível carregar suas preferências de notificações.
          </p>
          <p>
            <button onClick={retry} type="button">
              Tentar novamente
            </button>
          </p>
        </>
      )}
      {state === 'ready' && selected !== null && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset
            aria-describedby="notification-types-note"
            className="field notification-types"
          >
            <legend>Tipos que você pode desligar</legend>
            {notificationTypes.map((type) => {
              const id = `notification-type-${type}`;
              return (
                <div className="notification-type" key={type}>
                  <input
                    aria-describedby={`${id}-hint`}
                    checked={selected[type]}
                    disabled={saving}
                    id={id}
                    onChange={(event) => {
                      setSelected({
                        ...selected,
                        [type]: event.target.checked,
                      });
                      setMessage(null);
                    }}
                    type="checkbox"
                  />
                  <div>
                    <label htmlFor={id}>{typeCopy[type].label}</label>
                    <p className="field-note" id={`${id}-hint`}>
                      {typeCopy[type].hint}
                    </p>
                  </div>
                </div>
              );
            })}
          </fieldset>
          <p>
            <strong>Segurança: sempre ligada.</strong> Você recebe uma
            notificação quando a senha da sua conta é alterada e quando todas as
            sessões são encerradas de uma vez. Notificações de segurança não
            podem ser desligadas.
          </p>
          <p className="field-note" id="notification-types-note">
            Desligar um tipo mantém as notificações que você já tem. Ligar de
            novo vale só para o que acontecer depois: o que ocorreu enquanto o
            tipo estava desligado não aparece.
          </p>
          <button disabled={unchanged || saving} type="submit">
            {saving ? 'Salvando…' : 'Salvar notificações'}
          </button>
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
        </form>
      )}
    </section>
  );
}

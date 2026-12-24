'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { formatInstant } from '../seguranca/session-contract';
import {
  appendNotifications,
  notificationListPath,
  notificationText,
  notificationTypeLabel,
  parseDestination,
  parseNotificationPage,
  parseUnreadCount,
  suggestsPasswordReset,
  unreadSummary,
  type NotificationFilter,
  type NotificationItem,
  type NotificationPage,
} from './notification-contract';

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'unavailable';
type Action = Readonly<{ id: string; kind: 'open' | 'read' }>;
/** Shown next to what it is about: an item, the whole list or its end. */
type Message = Readonly<{
  place: 'list' | 'more' | Readonly<{ itemId: string }>;
  kind: 'status' | 'error';
  text: string;
}>;

const filters: readonly Readonly<{
  label: string;
  value: NotificationFilter;
}>[] = [
  { label: 'Todas', value: 'all' },
  { label: 'Não lidas', value: 'unread' },
];

const emptyTexts: Readonly<Record<NotificationFilter, string>> = {
  all: 'Você não tem notificações.',
  unread: 'Você não tem notificações não lidas.',
};

async function readPage(
  filter: NotificationFilter,
  cursor: string | null,
  signal: AbortSignal,
): Promise<NotificationPage | 'unauthorized' | 'unavailable'> {
  try {
    const response = await fetch(notificationListPath(filter, cursor), {
      cache: 'no-store',
      signal,
    });
    if (response.status === 401) return 'unauthorized';
    if (!response.ok) return 'unavailable';
    return parseNotificationPage(await response.json()) ?? 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function headingId(id: string): string {
  return `notification-${id}`;
}

export function NotificationCenter(): ReactNode {
  const router = useRouter();
  const [state, setState] = useState<LoadState>('loading');
  const [filter, setFilter] = useState<NotificationFilter>('all');
  const [attempt, setAttempt] = useState(0);
  const [items, setItems] = useState<readonly NotificationItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [unread, setUnread] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  // State updates are asynchronous: the ref stops a second click right away.
  const busyRef = useRef(false);
  /** Ends with the list on screen: another filter, a retry or leaving. */
  const listRef = useRef<AbortController | null>(null);
  const focusRef = useRef<string | null>(null);
  /** Only the latest count request may change the number shown. */
  const countRequestRef = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);

  const loadCount = useCallback(async (signal: AbortSignal): Promise<void> => {
    const request = ++countRequestRef.current;
    let count: number | null = null;
    try {
      const response = await fetch('/api/notifications/unread-count', {
        cache: 'no-store',
        signal,
      });
      if (response.ok) count = parseUnreadCount(await response.json());
    } catch {
      count = null;
    }
    if (!signal.aborted && request === countRequestRef.current)
      setUnread(count);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    listRef.current = controller;
    async function load(): Promise<void> {
      const page = await readPage(filter, null, controller.signal);
      if (controller.signal.aborted) return;
      if (typeof page === 'string') {
        setState(page);
        return;
      }
      setItems(page.items);
      setNextCursor(page.nextCursor);
      setState('ready');
    }
    void load();
    void loadCount(controller.signal);
    return () => {
      controller.abort();
    };
  }, [attempt, filter, loadCount]);

  useEffect(() => {
    if (message !== null) messageRef.current?.focus();
  }, [message]);

  useEffect(() => {
    // The control in use is gone: the focus goes to the item it was about.
    if (focusRef.current === null) return;
    document.getElementById(focusRef.current)?.focus();
    focusRef.current = null;
  }, [items]);

  function restart(): void {
    setMessage(null);
    setItems([]);
    setNextCursor(null);
    setState('loading');
  }

  function choose(value: NotificationFilter): void {
    if (busyRef.current || value === filter) return;
    restart();
    setFilter(value);
  }

  function retry(): void {
    restart();
    headingRef.current?.focus();
    setAttempt((current) => current + 1);
  }

  function endSession(): void {
    setItems([]);
    setUnread(null);
    setMessage(null);
    setState('unauthorized');
    headingRef.current?.focus();
  }

  /** Past the 90 days, or never owned: the API does not tell them apart. */
  function drop(id: string, signal: AbortSignal): void {
    void loadCount(signal);
    setItems((current) => current.filter((item) => item.id !== id));
    setMessage({
      place: 'list',
      kind: 'status',
      text: 'Essa notificação não está mais disponível. Nós a retiramos da lista.',
    });
  }

  async function loadMore(cursor: string): Promise<void> {
    const signal = listRef.current?.signal;
    if (busyRef.current || signal === undefined) return;
    busyRef.current = true;
    setLoadingMore(true);
    setMessage(null);
    const page = await readPage(filter, cursor, signal);
    busyRef.current = false;
    if (signal.aborted) return;
    setLoadingMore(false);
    if (page === 'unauthorized') {
      endSession();
      return;
    }
    if (page === 'unavailable') {
      setMessage({
        place: 'more',
        kind: 'error',
        text: 'Não foi possível carregar mais notificações. Tente novamente.',
      });
      return;
    }
    const merged = appendNotifications(items, page.items);
    const first = merged[items.length];
    if (first === undefined) headingRef.current?.focus();
    else focusRef.current = headingId(first.id);
    setItems(merged);
    setNextCursor(page.nextCursor);
  }

  async function run(
    action: Action,
    request: (signal: AbortSignal) => Promise<Response>,
    succeed: (response: Response, signal: AbortSignal) => Promise<boolean>,
    failure: string,
  ): Promise<void> {
    const signal = listRef.current?.signal;
    if (busyRef.current || signal === undefined) return;
    busyRef.current = true;
    setPending(action);
    setMessage(null);
    let done: boolean;
    let status = 0;
    try {
      const response = await request(signal);
      status = response.status;
      done = response.ok && (await succeed(response, signal));
    } catch {
      done = false;
    }
    busyRef.current = false;
    if (signal.aborted) return;
    setPending(null);
    if (done) return;
    if (status === 401) endSession();
    else if (status === 404) drop(action.id, signal);
    else
      setMessage({
        place: { itemId: action.id },
        kind: 'error',
        text: failure,
      });
  }

  function markRead(id: string): void {
    void run(
      { id, kind: 'read' },
      (signal) =>
        fetch(`/api/notifications/${id}/read`, {
          cache: 'no-store',
          method: 'POST',
          signal,
        }),
      async (response, signal) => {
        const data: unknown = await response.json();
        const [read] =
          parseNotificationPage({ items: [data], nextCursor: null })?.items ??
          [];
        if (read?.readAt == null) return false;
        if (signal.aborted) return true;
        focusRef.current = headingId(id);
        // It stays in the unread list until the next load, so the keyboard
        // position is not lost.
        setItems((current) =>
          current.map((item) => (item.id === id ? read : item)),
        );
        void loadCount(signal);
        return true;
      },
      'Não foi possível marcar como lida. Tente novamente.',
    );
  }

  function open(id: string): void {
    void run(
      { id, kind: 'open' },
      (signal) =>
        fetch(`/api/notifications/${id}/target`, { cache: 'no-store', signal }),
      async (response, signal) => {
        const destination = parseDestination(await response.json());
        if (destination === null) return false;
        if (signal.aborted) return true;
        if (destination.status === 'available') router.push(destination.href);
        else
          setMessage({
            place: { itemId: id },
            kind: 'status',
            text: 'Registro indisponível. Não é possível abri-lo agora.',
          });
        return true;
      },
      'Não foi possível abrir o registro. Tente novamente.',
    );
  }

  const busy = pending !== null || loadingMore;
  const noticeItemId =
    typeof message?.place === 'object' ? message.place.itemId : null;
  const notice = message !== null && (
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
  );

  return (
    <section
      aria-labelledby="notifications-title"
      className="notification-center"
    >
      <h2 id="notifications-title" ref={headingRef} tabIndex={-1}>
        Suas notificações
      </h2>
      {state === 'unauthorized' ? (
        <p role="alert">
          Sua sessão terminou ou foi encerrada.{' '}
          <Link href="/entrar">Entre novamente</Link> para ver suas
          notificações.
        </p>
      ) : (
        <>
          {unread !== null && <p>{unreadSummary(unread)}</p>}
          <div
            aria-label="Filtrar notificações"
            className="account-filters"
            role="group"
          >
            {filters.map(({ label, value }) => (
              <button
                aria-disabled={busy}
                aria-pressed={filter === value}
                className={filter === value ? 'selected' : ''}
                key={value}
                onClick={() => {
                  choose(value);
                }}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}
      {message?.place === 'list' && notice}
      {state === 'loading' && <p role="status">Carregando notificações…</p>}
      {state === 'unavailable' && (
        <>
          <p role="alert">Não foi possível carregar suas notificações.</p>
          <p>
            <button onClick={retry} type="button">
              Tentar novamente
            </button>
          </p>
        </>
      )}
      {state === 'ready' && items.length === 0 && nextCursor === null && (
        <p role="status">{emptyTexts[filter]}</p>
      )}
      {state === 'ready' && items.length > 0 && (
        <>
          <p className="account-note">
            Da mais recente para a mais antiga. Abrir o registro não marca a
            notificação como lida.
          </p>
          <ul className="account-list">
            {items.map((item) => (
              <NotificationCard
                busy={busy}
                item={item}
                key={item.id}
                notice={noticeItemId === item.id && notice}
                onOpen={() => {
                  open(item.id);
                }}
                onRead={() => {
                  markRead(item.id);
                }}
                pending={pending?.id === item.id ? pending.kind : null}
              />
            ))}
          </ul>
        </>
      )}
      {message?.place === 'more' && notice}
      {state === 'ready' && nextCursor !== null && (
        <div className="account-actions">
          <button
            aria-disabled={busy}
            onClick={() => {
              void loadMore(nextCursor);
            }}
            type="button"
          >
            {loadingMore ? 'Carregando…' : 'Carregar mais'}
          </button>
        </div>
      )}
    </section>
  );
}

function NotificationCard({
  busy,
  item,
  notice,
  onOpen,
  onRead,
  pending,
}: Readonly<{
  busy: boolean;
  item: NotificationItem;
  notice: ReactNode;
  onOpen: () => void;
  onRead: () => void;
  pending: Action['kind'] | null;
}>): ReactNode {
  const text = notificationText(item);
  const read = item.readAt !== null;
  const openLabel = pending === 'open' ? 'Abrindo…' : 'Abrir registro';
  const readLabel = pending === 'read' ? 'Marcando…' : 'Marcar como lida';
  return (
    <li className={read ? 'account-card' : 'account-card notification-unread'}>
      <h3 id={headingId(item.id)} tabIndex={-1}>
        {text}{' '}
        <span className="notification-state">{read ? 'Lida' : 'Não lida'}</span>
      </h3>
      <p className="field-note">
        {notificationTypeLabel(item.type)} · Recebida em{' '}
        <time dateTime={item.createdAt}>{formatInstant(item.createdAt)}</time>
      </p>
      {suggestsPasswordReset(item.trigger) && (
        <p className="field-note">
          Não foi você? <Link href="/recuperar-senha">Redefina sua senha</Link>.
          Isso também encerra todas as sessões.
        </p>
      )}
      {notice}
      <div className="account-actions">
        <button
          aria-disabled={busy}
          aria-label={`${openLabel}: ${text}`}
          onClick={onOpen}
          type="button"
        >
          {openLabel}
        </button>
        {!read && (
          <button
            aria-disabled={busy}
            aria-label={`${readLabel}: ${text}`}
            onClick={onRead}
            type="button"
          >
            {readLabel}
          </button>
        )}
      </div>
    </li>
  );
}

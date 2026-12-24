'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { ExportCard, type ExportAction } from './export-card';
import {
  isExportItem,
  parseExportList,
  type ExportItem,
  type ExportRequest,
} from './export-contract';
import { ExportForm } from './export-form';
import {
  acceptedMessage,
  endedMessage,
  requestErrorMessage,
} from './export-messages';
import {
  isActive,
  isUnknownOutcome,
  pollDelay,
  repeatRequest,
  requestKeyFor,
  type PendingRequest,
} from './export-request';
import { responseFileName, saveFile } from './save-file';

/** The list as read, or null when it could not be read. */
type ListRead = readonly ExportItem[] | null;
type Access = 'disabled' | 'forbidden' | 'unauthorized';
type State = Access | 'loading' | 'ready' | 'unavailable';
type Message = Readonly<{
  kind: 'status' | 'error';
  text: string;
  /** Moves the focus to the message; never for news of the background. */
  focus: boolean;
}>;

const idle = { delete: null, download: null, repeat: null } as const;

/** The states that close the whole screen; 404 only in the list means off. */
function accessOf(status: number): Access | null {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  return null;
}

/** The id of the accepted export, or null in an unexpected answer. */
async function acceptedId(response: Response): Promise<string | null> {
  try {
    const data: unknown = await response.json();
    return isExportItem(data) ? data.id : null;
  } catch {
    return null;
  }
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const data: unknown = await response.json();
    return typeof data === 'object' &&
      data !== null &&
      'code' in data &&
      typeof data.code === 'string'
      ? data.code
      : undefined;
  } catch {
    return undefined;
  }
}

/** Requests, follows, downloads and deletes exports (US-085, ADR-062). */
export function ExportManager(): ReactNode {
  const id = useId();
  const privacyNoteId = `${id}-privacy`;
  const [state, setState] = useState<State>('loading');
  const [items, setItems] = useState<readonly ExportItem[]>([]);
  const [failures, setFailures] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [busy, setBusy] =
    useState<Readonly<Record<ExportAction, string | null>>>(idle);
  // State updates are asynchronous: the refs stop a second click right away.
  const busyRef = useRef<Record<'delete' | 'download' | 'request', boolean>>({
    delete: false,
    download: false,
    request: false,
  });
  const itemsRef = useRef<readonly ExportItem[]>([]);
  const loadedAtRef = useRef(0);
  const listRef = useRef<AbortController | null>(null);
  const latestReadRef = useRef<Promise<ListRead> | null>(null);
  const downloadRef = useRef<AbortController | null>(null);
  /** The last request, while it is not known if it created an export. */
  const unresolvedRef = useRef<PendingRequest | null>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  /** The newest read wins, so an old answer never brings back a deletion. */
  const read = useCallback(async (): Promise<ListRead> => {
    listRef.current?.abort();
    const abort = new AbortController();
    listRef.current = abort;
    let next: State = 'unavailable';
    let list: ListRead = null;
    try {
      const response = await fetch('/api/exports', {
        cache: 'no-store',
        signal: abort.signal,
      });
      if (response.status === 404) next = 'disabled';
      else if (response.ok) list = parseExportList(await response.json());
      else next = accessOf(response.status) ?? 'unavailable';
    } catch {
      next = 'unavailable';
    }
    // Whoever waited for a replaced read gets the answer of the newest one.
    if (listRef.current !== abort) return latestReadRef.current;
    if (abort.signal.aborted) return null;
    loadedAtRef.current = Date.now();
    if (list !== null) {
      const news = endedMessage(itemsRef.current, list);
      itemsRef.current = list;
      setItems(list);
      setFailures(0);
      setState('ready');
      if (news !== null) setMessage({ ...news, focus: false });
      return list;
    }
    if (next !== 'unavailable') {
      itemsRef.current = [];
      setItems([]);
      setState(next);
      return null;
    }
    setFailures((value) => value + 1);
    // A list already shown stays, with a notice.
    setState((current) => (current === 'ready' ? current : 'unavailable'));
    return null;
  }, []);

  const load = useCallback((): Promise<ListRead> => {
    const started = read();
    latestReadRef.current = started;
    return started;
  }, [read]);

  useEffect(() => {
    void load();
    return () => {
      listRef.current?.abort();
      downloadRef.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    const update = (): void => {
      setHidden(document.hidden);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const active = state === 'ready' && items.some(isActive);
  // After a failed read the list may be missing an export in progress.
  const watching = active || (state === 'ready' && failures > 0);
  useEffect(() => {
    const delay = pollDelay({
      active: watching,
      elapsedMs: Date.now() - loadedAtRef.current,
      failures,
      hidden,
    });
    if (delay === null) return;
    const timer = setTimeout(() => void load(), delay);
    return () => {
      clearTimeout(timer);
    };
  }, [failures, hidden, items, load, watching]);

  useEffect(() => {
    if (message?.focus === true) messageRef.current?.focus();
  }, [message]);

  function say(kind: Message['kind'], text: string, focus = true): void {
    setMessage({ focus, kind, text });
  }

  function close(access: Access): void {
    itemsRef.current = [];
    setItems([]);
    setState(access);
  }

  /** The refusal to show, or null when the request was accepted or closed. */
  async function request(body: ExportRequest): Promise<string | null> {
    const unresolved = unresolvedRef.current;
    const pending = requestKeyFor(unresolved, JSON.stringify(body), () =>
      crypto.randomUUID(),
    );
    unresolvedRef.current = pending;
    try {
      const response = await fetch('/api/exports', {
        body: pending.body,
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': pending.key,
        },
        method: 'POST',
      });
      if (!isUnknownOutcome(response.status)) unresolvedRef.current = null;
      if (response.ok) {
        const id = await acceptedId(response);
        const list = await load();
        say('status', acceptedMessage(id, pending === unresolved, list));
        return null;
      }
      const access =
        response.status === 404 ? 'disabled' : accessOf(response.status);
      if (access !== null) {
        close(access);
        return null;
      }
      const code = await errorCode(response);
      if (isUnknownOutcome(response.status)) await load();
      // Another tab or device may have changed what is listed here.
      if (response.status === 409) void load();
      return requestErrorMessage(response.status, code);
    } catch {
      await load();
      return requestErrorMessage(503);
    }
  }

  async function submit(body: ExportRequest): Promise<void> {
    if (busyRef.current.request) return;
    busyRef.current.request = true;
    setRequesting(true);
    setFormError(null);
    setMessage(null);
    setFormError(await request(body));
    setRequesting(false);
    busyRef.current.request = false;
  }

  async function repeat(item: ExportItem): Promise<void> {
    if (busyRef.current.request) return;
    busyRef.current.request = true;
    setBusy((current) => ({ ...current, repeat: item.id }));
    setMessage(null);
    setFormError(null);
    const refusal = await request(repeatRequest(item));
    if (refusal !== null) say('error', refusal);
    setBusy((current) => ({ ...current, repeat: null }));
    busyRef.current.request = false;
  }

  async function remove(item: ExportItem): Promise<void> {
    if (busyRef.current.delete) return;
    busyRef.current.delete = true;
    setBusy((current) => ({ ...current, delete: item.id }));
    setMessage(null);
    setFormError(null);
    let status: number;
    try {
      const response = await fetch(`/api/exports/${item.id}`, {
        cache: 'no-store',
        method: 'DELETE',
      });
      status = response.status;
    } catch {
      status = 503;
    }
    const access = accessOf(status);
    if (access !== null) close(access);
    else if (status === 204 || status === 404) {
      // The same scope asked for again must be a new export (ADR-062).
      unresolvedRef.current = null;
      itemsRef.current = itemsRef.current.filter(({ id }) => id !== item.id);
      setItems(itemsRef.current);
      await load();
      say(
        'status',
        status === 204
          ? 'Exportação excluída.'
          : 'Esta exportação já não existia. A lista foi atualizada.',
      );
    } else say('error', 'Não foi possível excluir. Tente novamente.');
    setBusy((current) => ({ ...current, delete: null }));
    busyRef.current.delete = false;
  }

  async function download(item: ExportItem): Promise<void> {
    if (busyRef.current.download) return;
    busyRef.current.download = true;
    const abort = new AbortController();
    downloadRef.current = abort;
    setBusy((current) => ({ ...current, download: item.id }));
    setMessage(null);
    try {
      const response = await fetch(`/api/exports/${item.id}/download`, {
        cache: 'no-store',
        method: 'POST',
        signal: abort.signal,
      });
      const access = accessOf(response.status);
      if (access !== null) close(access);
      else if (response.status === 404) {
        await load();
        say(
          'error',
          'Este arquivo não está mais disponível: ele expirou, foi excluído ou seu acesso mudou. A lista foi atualizada.',
        );
      } else if (!response.ok)
        say('error', 'Não foi possível baixar o arquivo. Tente novamente.');
      else {
        const file = await response.blob();
        if (item.sizeBytes !== null && file.size !== item.sizeBytes)
          throw new Error('incomplete file');
        saveFile(file, responseFileName(response.headers, item.format));
        say(
          'status',
          'Arquivo entregue ao navegador. Guarde-o em um lugar seguro.',
          false,
        );
      }
    } catch {
      if (!abort.signal.aborted) {
        await load();
        say(
          'error',
          'O download foi interrompido e nenhum arquivo foi salvo. Se a exportação ainda estiver na lista, tente novamente.',
        );
      }
    } finally {
      setBusy((current) => ({ ...current, download: null }));
      busyRef.current.download = false;
    }
  }

  function act(action: ExportAction, item: ExportItem): void {
    if (action === 'delete') void remove(item);
    else if (action === 'download') void download(item);
    else void repeat(item);
  }

  function retry(): void {
    setMessage(null);
    setState('loading');
    headingRef.current?.focus();
    void load();
  }

  if (state === 'disabled')
    return (
      <section aria-labelledby={`${id}-off`}>
        <h2 id={`${id}-off`}>Exportação indisponível</h2>
        <p role="status">
          A exportação de dados está desligada neste servidor. Não é possível
          pedir nem baixar exportações agora. Seus registros continuam
          disponíveis nas outras páginas.
        </p>
      </section>
    );
  if (state === 'unauthorized')
    return (
      <p role="alert">
        Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> para
        exportar seus dados.
      </p>
    );
  if (state === 'forbidden')
    return <p role="alert">Você não tem acesso à exportação de dados.</p>;

  return (
    <div className="session-manager">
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
      <section aria-labelledby={`${id}-list`}>
        <h2 id={`${id}-list`} ref={headingRef} tabIndex={-1}>
          Suas exportações
        </h2>
        {state === 'loading' && <p role="status">Carregando exportações…</p>}
        {state === 'unavailable' && (
          <p role="alert">
            Não foi possível carregar suas exportações.{' '}
            <button onClick={retry} type="button">
              Tentar novamente
            </button>
          </p>
        )}
        {state === 'ready' && (
          <>
            <p className="success-panel" id={privacyNoteId}>
              <strong>Cuidado com o arquivo.</strong> Ele contém seus dados
              financeiros e o e-mail e o telefone completos dos seus contatos.
              Guarde-o em um lugar seguro e não o envie a quem não deva ver
              essas informações.
            </p>
            {failures > 0 && (
              <p role="status">
                Não foi possível atualizar a lista. Ela pode estar incompleta ou
                desatualizada.
              </p>
            )}
            {items.length === 0 && failures === 0 && (
              <p>Você ainda não tem exportações. Peça a primeira abaixo.</p>
            )}
            {items.length > 0 && (
              <>
                <p className="account-note">
                  Os horários estão no fuso deste aparelho.
                  {active &&
                    ' O estado é atualizado sozinho enquanto esta página estiver visível.'}
                </p>
                <ul className="account-list">
                  {items.map((item, index) => (
                    <ExportCard
                      busy={busy}
                      item={item}
                      key={item.id}
                      onAction={act}
                      position={`${String(index + 1)} de ${String(items.length)}`}
                      privacyNoteId={privacyNoteId}
                    />
                  ))}
                </ul>
              </>
            )}
            <p>
              <button onClick={() => void load()} type="button">
                Atualizar lista
              </button>
            </p>
          </>
        )}
      </section>
      {state === 'ready' && (
        <section aria-labelledby={`${id}-new`}>
          <h2 id={`${id}-new`}>Pedir uma exportação</h2>
          <ExportForm
            busy={requesting}
            error={formError}
            onRequest={(body) => void submit(body)}
            privacyNoteId={privacyNoteId}
          />
        </section>
      )}
    </div>
  );
}

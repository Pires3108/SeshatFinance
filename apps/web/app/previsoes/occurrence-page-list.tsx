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
  appendPage,
  isOccurrencePage,
  occurrencePageErrorOf,
  occurrencePagePath,
  occurrenceStatusLabel,
  type ListedOccurrence,
  type OccurrenceList,
  type OccurrenceStatus,
  type StatusLabel,
} from './decision-presentation';
import type { ForecastOccurrence } from './forecast-presentation';
import {
  OccurrenceRows,
  OccurrenceTable,
  type Acting,
} from './occurrence-rows';

type Load =
  | Readonly<{ status: 'loading' }>
  | Readonly<{
      status: 'ready';
      items: readonly ListedOccurrence[];
      nextCursor: string | null;
    }>
  | Readonly<{ status: 'error'; text: string; unauthorized: boolean }>;

type Fetched =
  | Readonly<{
      ok: true;
      items: readonly ListedOccurrence[];
      nextCursor: string | null;
    }>
  | Readonly<{ ok: false; status: number }>;

async function readPage(
  list: OccurrenceList,
  cursor: string | null,
): Promise<Fetched> {
  try {
    const response = await fetch(occurrencePagePath(list, cursor), {
      cache: 'no-store',
    });
    const data: unknown = await response.json().catch(() => null);
    if (response.ok && isOccurrencePage(data))
      return { items: data.items, nextCursor: data.nextCursor, ok: true };
    return { ok: false, status: response.ok ? 503 : response.status };
  } catch {
    return { ok: false, status: 503 };
  }
}

/** Empty continuation pages followed on the first load before showing them. */
const maxEmptyPages = 5;

const texts: Readonly<
  Record<
    OccurrenceList,
    Readonly<{ caption: string; empty: string; loading: string }>
  >
> = {
  archived: {
    caption: 'Ocorrências opcionais de recorrências arquivadas',
    empty: 'Nenhuma ocorrência de recorrência arquivada.',
    loading: 'Carregando arquivados…',
  },
  pending: {
    caption: 'Ocorrências vencidas que esperam uma decisão sua',
    empty: 'Nenhuma pendência: nada vencido esperando uma decisão sua.',
    loading: 'Carregando pendências…',
  },
};

type Props = Readonly<{
  list: OccurrenceList;
  acting: Acting;
  /** Changing it rereads the list from the first page. */
  revision: number;
}>;

/**
 * Pending ("Vencida") or archived occurrences, 50 per page, with "Carregar
 * mais" following the opaque cursor of the API (US-063).
 */
export function OccurrencePageList({
  list,
  acting,
  revision,
}: Props): ReactNode {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [more, setMore] = useState<'idle' | 'loading' | 'error'>('idle');
  const request = useRef(0);
  const summary = useRef<HTMLParagraphElement>(null);
  const focusSummary = useRef(false);

  useEffect(() => {
    if (!focusSummary.current) return;
    focusSummary.current = false;
    summary.current?.focus();
  });

  const first = useCallback(async (): Promise<void> => {
    request.current += 1;
    const current = request.current;
    setLoad({ status: 'loading' });
    setMore('idle');
    // A short or empty page with a cursor means "keep going" (the API caps
    // the work per request), so an empty first page is not "no items".
    let result = await readPage(list, null);
    for (
      let attempt = 1;
      attempt < maxEmptyPages &&
      result.ok &&
      result.items.length === 0 &&
      result.nextCursor !== null;
      attempt += 1
    ) {
      if (current !== request.current) return;
      result = await readPage(list, result.nextCursor);
    }
    if (current !== request.current) return;
    setLoad(
      result.ok
        ? {
            items: result.items,
            nextCursor: result.nextCursor,
            status: 'ready',
          }
        : {
            status: 'error',
            text: occurrencePageErrorOf(result.status),
            unauthorized: result.status === 401,
          },
    );
  }, [list]);

  useEffect(() => {
    void first();
  }, [first, revision]);

  async function loadMore(cursor: string): Promise<void> {
    const current = request.current;
    setMore('loading');
    const result = await readPage(list, cursor);
    if (current !== request.current) return;
    if (!result.ok) {
      setMore('error');
      return;
    }
    setMore('idle');
    // The button disappears after the last page: keep the keyboard on the
    // list instead of dropping focus to the top of the page.
    if (result.nextCursor === null) focusSummary.current = true;
    setLoad((previous) =>
      previous.status === 'ready'
        ? {
            items: appendPage(previous.items, result.items),
            nextCursor: result.nextCursor,
            status: 'ready',
          }
        : previous,
    );
  }

  const copy = texts[list];
  if (load.status === 'loading') return <p role="status">{copy.loading}</p>;
  if (load.status === 'error')
    return (
      <p className="form-message error" role="alert">
        {load.text}{' '}
        {load.unauthorized ? (
          <Link href="/entrar">Entrar novamente</Link>
        ) : (
          <button onClick={() => void first()} type="button">
            Tentar novamente
          </button>
        )}
      </p>
    );
  if (load.items.length === 0 && load.nextCursor === null)
    return <p>{copy.empty}</p>;

  const statuses = new Map<string, OccurrenceStatus>(
    load.items.map((item) => [item.id, item.status]),
  );
  const statusOf = (item: ForecastOccurrence): StatusLabel =>
    occurrenceStatusLabel(item, statuses.get(item.id) ?? 'overdue');
  const cursor = load.nextCursor;

  return (
    <>
      <OccurrenceTable
        caption={copy.caption}
        region={`Tabela: ${copy.caption}`}
      >
        <OccurrenceRows
          acting={acting}
          items={load.items}
          statusOf={statusOf}
        />
      </OccurrenceTable>
      <p aria-live="polite" ref={summary} tabIndex={-1}>
        {load.items.length === 1
          ? 'Mostrando 1 ocorrência.'
          : `Mostrando ${String(load.items.length)} ocorrências.`}
        {cursor === null ? ' Não há mais ocorrências.' : ''}
      </p>
      {cursor !== null && (
        <div className="account-actions">
          <button
            disabled={more === 'loading'}
            onClick={() => void loadMore(cursor)}
            type="button"
          >
            {more === 'loading' ? 'Carregando…' : 'Carregar mais'}
          </button>
        </div>
      )}
      {more === 'error' && (
        <p className="form-message error" role="alert">
          Não foi possível carregar mais ocorrências. Use “Carregar mais” para
          tentar novamente.
        </p>
      )}
    </>
  );
}

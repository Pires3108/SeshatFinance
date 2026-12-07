'use client';

import Link from 'next/link';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import {
  SEARCH_TERM_MAX_LENGTH,
  SEARCH_TERM_MIN_LENGTH,
  normalizeSearchTerm,
  searchNavigationCatalog,
} from '../../lib/navigation-catalog';

import {
  groupResults,
  isSearchPage,
  lifecycleLabels,
  pageResult,
  recordResult,
  resultCountMessage,
  typeLabels,
  type SearchPage,
  type SearchResult,
} from './search-contract';

type Failure = 'unauthorized' | 'rate_limited' | 'invalid' | 'unavailable';

type Search = Readonly<{ term: string; includeTrash: boolean }>;

type State =
  | { kind: 'idle' }
  | { kind: 'loading'; search: Search }
  | { kind: 'failed'; search: Search; failure: Failure }
  | {
      kind: 'ready';
      search: Search;
      pages: readonly SearchResult[];
      records: readonly SearchResult[];
      nextCursor: string | null;
    };

type More = 'idle' | 'loading' | Failure;

type Outcome = { ok: true; page: SearchPage } | { ok: false; failure: Failure };

const failureCopy: Readonly<Record<Failure, string>> = {
  unauthorized: 'Seu acesso expirou. Entre novamente para pesquisar.',
  rate_limited:
    'Muitas pesquisas em pouco tempo. Aguarde um instante e tente novamente.',
  invalid: 'Não foi possível usar este termo. Revise-o e tente novamente.',
  unavailable: 'Não foi possível pesquisar agora. Tente novamente.',
};

const RESULT_SELECTOR = 'a[data-search-result]';

async function requestRecords(
  search: Search,
  cursor: string | null,
  signal: AbortSignal,
): Promise<Outcome> {
  try {
    // POST keeps the term in the body: never in the URL or history.
    const response = await fetch('/api/search', {
      body: JSON.stringify({
        term: search.term,
        includeTrash: search.includeTrash,
        ...(cursor === null ? {} : { cursor }),
      }),
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
      signal,
    });
    if (response.status === 401) return { ok: false, failure: 'unauthorized' };
    if (response.status === 429) return { ok: false, failure: 'rate_limited' };
    if (response.status === 400) return { ok: false, failure: 'invalid' };
    const data: unknown = response.ok ? await response.json() : null;
    return isSearchPage(data)
      ? { ok: true, page: data }
      : { ok: false, failure: 'unavailable' };
  } catch {
    return { ok: false, failure: 'unavailable' };
  }
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const links = Array.from(
    event.currentTarget.querySelectorAll<HTMLAnchorElement>(RESULT_SELECTOR),
  );
  const current = links.findIndex((link) => link === document.activeElement);
  if (current === -1) return;
  event.preventDefault();
  const next =
    event.key === 'ArrowDown'
      ? Math.min(current + 1, links.length - 1)
      : Math.max(current - 1, 0);
  links[next]?.focus();
}

function ResultItem({ result }: Readonly<{ result: SearchResult }>): ReactNode {
  const badge = lifecycleLabels[result.lifecycle];
  return (
    <li className="account-card search-result">
      <Link data-search-result="" href={result.route}>
        <span className="search-result-type">{typeLabels[result.group]}</span>
        <strong>{result.title}</strong>
        {badge !== null && (
          <span className="forecast-entry-badge">{badge}</span>
        )}
      </Link>
      {result.subtitle !== null && <p>{result.subtitle}</p>}
    </li>
  );
}

export function GlobalSearch(): ReactNode {
  const [term, setTerm] = useState('');
  const [includeTrash, setIncludeTrash] = useState(false);
  const [validation, setValidation] = useState('');
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [more, setMore] = useState<More>('idle');
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const failureRef = useRef<HTMLDivElement>(null);

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );

  useEffect(() => {
    if (state.kind === 'failed') failureRef.current?.focus();
  }, [state.kind]);

  function nextSignal(): AbortSignal {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    return next.signal;
  }

  async function run(search: Search): Promise<void> {
    const signal = nextSignal();
    setMore('idle');
    setState({ kind: 'loading', search });
    const pages = searchNavigationCatalog(search.term).map(pageResult);
    const outcome = await requestRecords(search, null, signal);
    if (signal.aborted) return;
    if (!outcome.ok) {
      setState({ kind: 'failed', search, failure: outcome.failure });
      return;
    }
    setState({
      kind: 'ready',
      search,
      pages,
      records: outcome.page.items.map(recordResult),
      nextCursor: outcome.page.nextCursor,
    });
  }

  async function loadMore(
    ready: Extract<State, { kind: 'ready' }>,
    cursor: string,
  ): Promise<void> {
    const signal = nextSignal();
    setMore('loading');
    const outcome = await requestRecords(ready.search, cursor, signal);
    if (signal.aborted) return;
    if (!outcome.ok) {
      setMore(outcome.failure);
      return;
    }
    setMore('idle');
    const seen = new Set(ready.records.map((record) => record.key));
    setState({
      ...ready,
      records: [
        ...ready.records,
        ...outcome.page.items
          .map(recordResult)
          .filter((record) => !seen.has(record.key)),
      ],
      nextCursor: outcome.page.nextCursor,
    });
  }

  function submit(event: SyntheticEvent<HTMLFormElement, SubmitEvent>): void {
    event.preventDefault();
    const trimmed = term.trim();
    if (
      Array.from(normalizeSearchTerm(trimmed)).length < SEARCH_TERM_MIN_LENGTH
    ) {
      setValidation(
        `Digite pelo menos ${String(SEARCH_TERM_MIN_LENGTH)} caracteres para pesquisar.`,
      );
      input.current?.focus();
      return;
    }
    setValidation('');
    void run({ term: trimmed, includeTrash });
  }

  function toggleTrash(checked: boolean): void {
    setIncludeTrash(checked);
    // Unchecking must drop trashed items: repeat the last search.
    if (state.kind !== 'idle')
      void run({ term: state.search.term, includeTrash: checked });
  }

  const ready = state.kind === 'ready' ? state : null;
  const results = ready === null ? [] : [...ready.pages, ...ready.records];
  const groups = groupResults(results);
  const cursor = ready === null ? null : ready.nextCursor;
  const announcement =
    state.kind === 'loading'
      ? 'Pesquisando…'
      : ready === null
        ? ''
        : resultCountMessage(results.length, ready.nextCursor !== null);

  return (
    <>
      <form className="search-form" noValidate onSubmit={submit} role="search">
        <div className="field">
          <label htmlFor="search-term">Termo da pesquisa</label>
          <input
            aria-describedby={
              validation === ''
                ? 'search-term-hint'
                : 'search-term-hint search-term-error'
            }
            aria-invalid={validation !== ''}
            autoComplete="off"
            enterKeyHint="search"
            id="search-term"
            maxLength={SEARCH_TERM_MAX_LENGTH}
            onChange={(event) => {
              setTerm(event.target.value);
            }}
            ref={input}
            type="search"
            value={term}
          />
          <p className="field-note" id="search-term-hint">
            Pesquise páginas, contas, movimentações, entidades, metas e
            investimentos. Maiúsculas e acentos não fazem diferença.
          </p>
          {validation !== '' && (
            <p className="form-message error" id="search-term-error">
              {validation}
            </p>
          )}
        </div>
        <div className="field">
          <label className="search-trash">
            <input
              checked={includeTrash}
              onChange={(event) => {
                toggleTrash(event.target.checked);
              }}
              type="checkbox"
            />{' '}
            Incluir itens da lixeira
          </label>
        </div>
        <button
          className="primary-action"
          disabled={state.kind === 'loading'}
          type="submit"
        >
          Pesquisar
        </button>
      </form>

      <p aria-live="polite" className="search-summary" role="status">
        {announcement}
      </p>

      {state.kind === 'failed' && (
        <div ref={failureRef} role="alert" tabIndex={-1}>
          <p className="form-message error">{failureCopy[state.failure]}</p>
          {state.failure === 'unauthorized' ? (
            <p>
              <Link href="/entrar">Entrar</Link>
            </p>
          ) : (
            <p>
              <button onClick={() => void run(state.search)} type="button">
                Tentar novamente
              </button>
            </p>
          )}
        </div>
      )}

      {ready !== null && results.length === 0 && (
        <div className="search-empty">
          <p>Nenhum resultado para esta pesquisa.</p>
          <p>
            Confira a grafia ou use apenas um trecho do nome.
            {!ready.search.includeTrash &&
              ' Itens na lixeira só aparecem com “Incluir itens da lixeira”.'}
          </p>
        </div>
      )}

      {groups.length > 0 && (
        <div className="search-results" onKeyDown={moveFocus}>
          {groups.map((group) => (
            <section
              aria-labelledby={`search-group-${group.key}`}
              key={group.key}
            >
              <h2 id={`search-group-${group.key}`}>{group.heading}</h2>
              <ul className="account-list">
                {group.results.map((result) => (
                  <ResultItem key={result.key} result={result} />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {ready !== null && cursor !== null && (
        <div className="account-actions">
          <button
            disabled={more === 'loading'}
            onClick={() => void loadMore(ready, cursor)}
            type="button"
          >
            {more === 'loading' ? 'Carregando…' : 'Carregar mais'}
          </button>
        </div>
      )}
      {more !== 'idle' && more !== 'loading' && (
        <p className="form-message error" role="alert">
          {more === 'rate_limited'
            ? failureCopy.rate_limited
            : 'Não foi possível carregar mais resultados.'}{' '}
          Use “Carregar mais” para tentar novamente.
        </p>
      )}
    </>
  );
}

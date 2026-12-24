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

import type { Account, AccountWithBalance } from '../accounts/account-contract';
import {
  accountLabel,
  findAccount,
  type AccountsState,
} from './import-accounts';
import {
  isBatchPage,
  type ImportBatch,
  type ImportBatchPage,
} from './import-contract';
import {
  HISTORY_PAGE_SIZE,
  historyAction,
  historyRange,
  lastPageOffset,
  PREVIEW_RETENTION_NOTE,
  rowCountsText,
} from './import-history';
import { failureMessage, statusLabel } from './import-messages';

type Props = Readonly<{
  /** Active accounts the page already loaded. */
  accounts: readonly AccountWithBalance[];
  accountsReady: boolean;
  /** Archived and trashed accounts read so far. */
  inactive: ReadonlyMap<string, Account>;
  namesState: AccountsState;
  /** Asks for accounts that are not among the active ones. */
  onAccountsNeeded: (accountIds: readonly string[]) => void;
  onResume: (batch: ImportBatch) => void;
  /** A new value reads the page on screen again, keeping the focus. */
  revision: number;
  /** Handles 401 and 403 for the whole page; true when it did. */
  onExpire: (status: number) => boolean;
}>;

async function readPage(
  offset: number,
): Promise<Readonly<{ status: number; page: ImportBatchPage | null }>> {
  try {
    const response = await fetch(
      `/api/imports?offset=${String(offset)}&limit=${String(HISTORY_PAGE_SIZE)}`,
      { cache: 'no-store' },
    );
    const data: unknown = response.ok ? await response.json() : null;
    return {
      page: isBatchPage(data) ? data : null,
      status: response.status,
    };
  } catch {
    return { page: null, status: 503 };
  }
}

function formatInstant(value: string): string {
  return new Date(value).toLocaleString('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

/**
 * Every import of the holder, newest first (US-080): the way back to a
 * preview left open and to the reversal of a confirmed batch.
 */
export function ImportHistoryList({
  accounts,
  accountsReady,
  inactive,
  namesState,
  onAccountsNeeded,
  onResume,
  revision,
  onExpire,
}: Props): ReactNode {
  const id = useId();
  const [page, setPage] = useState<ImportBatchPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  /** Offset of the page that failed to load; null when none did. */
  const [failedOffset, setFailedOffset] = useState<number | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** Only the latest request may change the list. */
  const requestRef = useRef(0);
  /** The page last asked for, and whether its answer must move the focus. */
  const wantedRef = useRef({ focus: false, offset: 0 });

  const load = useCallback(
    async (nextOffset: number, focus: boolean): Promise<void> => {
      requestRef.current += 1;
      const request = requestRef.current;
      wantedRef.current = {
        focus: focus || wantedRef.current.focus,
        offset: nextOffset,
      };
      setLoading(true);
      setFailedOffset(null);
      let wanted = nextOffset;
      let result = await readPage(wanted);
      // The page asked for no longer exists: show the last one.
      if (
        result.page !== null &&
        result.page.items.length === 0 &&
        result.page.totalCount > 0
      ) {
        wanted = lastPageOffset(result.page.totalCount);
        result = await readPage(wanted);
      }
      if (request !== requestRef.current) return;
      const moveFocus = wantedRef.current.focus;
      setLoading(false);
      if (onExpire(result.status)) return;
      if (result.page === null) setFailedOffset(wanted);
      else {
        setPage(result.page);
        setOffset(wanted);
      }
      wantedRef.current = { focus: false, offset: wanted };
      if (moveFocus) headingRef.current?.focus();
    },
    [onExpire],
  );

  useEffect(() => {
    void load(wantedRef.current.offset, false);
    return () => {
      requestRef.current += 1;
    };
  }, [load, revision]);

  // Every page that loads asks again for the accounts still unnamed.
  useEffect(() => {
    if (page === null || !accountsReady) return;
    const known = new Set(accounts.map(({ account }) => account.id));
    const missing = page.items
      .map((batch) => batch.accountId)
      .filter((accountId) => !known.has(accountId));
    if (missing.length > 0) onAccountsNeeded(missing);
  }, [accounts, accountsReady, onAccountsNeeded, page]);

  const namesMissing =
    accountsReady &&
    namesState === 'unavailable' &&
    page?.items.some(
      (batch) => findAccount(batch.accountId, accounts, inactive) === null,
    ) === true;

  function goTo(nextOffset: number): void {
    if (!loading) void load(nextOffset, true);
  }

  const last = page === null ? 0 : offset + page.items.length;
  return (
    <section aria-busy={loading} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} ref={headingRef} tabIndex={-1}>
        Histórico de importações
      </h2>
      <p className="field-note">{PREVIEW_RETENTION_NOTE}</p>
      {/* Not a status role: the import above announces its own results. */}
      <p aria-live="polite" className="field-note" id={`${id}-range`}>
        {loading
          ? 'Carregando importações…'
          : page !== null && page.totalCount > 0
            ? historyRange(offset, page.items.length, page.totalCount)
            : ''}
      </p>
      {failedOffset !== null && !loading && (
        <p className="form-message error" role="alert">
          Não foi possível carregar o histórico de importações.{' '}
          <button onClick={() => void load(failedOffset, true)} type="button">
            Tentar novamente
          </button>
        </p>
      )}
      {namesMissing && !loading && (
        <p className="field-note">
          Não foi possível carregar o nome de algumas contas.{' '}
          <button onClick={() => void load(offset, true)} type="button">
            Carregar os nomes de novo
          </button>
        </p>
      )}
      {page?.totalCount === 0 && !loading && failedOffset === null && (
        <p>Nenhuma importação ainda. Envie um arquivo acima para começar.</p>
      )}
      {page !== null && page.items.length > 0 && (
        <>
          <div
            aria-labelledby={`${id}-title`}
            className="table-scroll"
            role="region"
            tabIndex={0}
          >
            <table
              aria-describedby={`${id}-range`}
              aria-labelledby={`${id}-title`}
              className="stack-table import-history"
            >
              <thead>
                <tr>
                  <th scope="col">Arquivo</th>
                  <th scope="col">Conta</th>
                  <th scope="col">Situação</th>
                  <th scope="col">Datas</th>
                  <th scope="col">Linhas</th>
                  <th scope="col">Ação</th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((batch) => (
                  <tr key={batch.id}>
                    <th data-label="Arquivo" scope="row">
                      {batch.fileName}
                    </th>
                    <td data-label="Conta">
                      {accountLabel(
                        findAccount(batch.accountId, accounts, inactive),
                        namesState,
                      )}
                    </td>
                    <td data-label="Situação">
                      {statusLabel(batch.status)}
                      {batch.status === 'failed' &&
                        `: ${failureMessage(batch.failureCode)}`}
                    </td>
                    <td data-label="Datas">
                      <BatchDates batch={batch} />
                    </td>
                    <td data-label="Linhas">{rowCountsText(batch.totals)}</td>
                    <td data-label="Ação">
                      <BatchAction batch={batch} onResume={onResume} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {page.totalCount > HISTORY_PAGE_SIZE && (
            <nav
              aria-label="Páginas do histórico de importações"
              className="account-filters"
            >
              <button
                disabled={offset === 0}
                onClick={() => {
                  goTo(Math.max(0, offset - HISTORY_PAGE_SIZE));
                }}
                type="button"
              >
                Mais recentes
              </button>
              <button
                disabled={last >= page.totalCount}
                onClick={() => {
                  goTo(offset + HISTORY_PAGE_SIZE);
                }}
                type="button"
              >
                Mais antigas
              </button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}

function BatchDates({ batch }: Readonly<{ batch: ImportBatch }>): ReactNode {
  return (
    <>
      <span>Enviada em {formatInstant(batch.createdAt)}</span>
      {batch.confirmedAt !== null && (
        <span>Confirmada em {formatInstant(batch.confirmedAt)}</span>
      )}
      {batch.reversedAt !== null && (
        <span>Revertida em {formatInstant(batch.reversedAt)}</span>
      )}
      {batch.discardedAt !== null && (
        <span>Descartada em {formatInstant(batch.discardedAt)}</span>
      )}
    </>
  );
}

function BatchAction({
  batch,
  onResume,
}: Readonly<{
  batch: ImportBatch;
  onResume: (batch: ImportBatch) => void;
}>): ReactNode {
  const action = historyAction(batch.status);
  const target = `${batch.fileName}, enviada em ${formatInstant(batch.createdAt)}`;
  if (action === 'resume')
    return (
      <button
        aria-label={`Continuar revisão: ${target}`}
        onClick={() => {
          onResume(batch);
        }}
        type="button"
      >
        Continuar revisão
      </button>
    );
  if (action === 'reverse')
    return (
      <Link
        aria-label={`Ver impacto e reverter: ${target}`}
        href={`/importacoes/${batch.id}/reverter`}
      >
        Ver impacto e reverter
      </Link>
    );
  return '—';
}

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

import type { ImportBatch, ImportReversalImpact } from './import-contract';
import { statusLabel } from './import-messages';
import {
  canReverse,
  closedMessage,
  countError,
  DEPENDENT_RECORDS_TIME_LIMIT_MS,
  dependencyGroups,
  dependencyLink,
  dependencyText,
  editedMessage,
  impactMessage,
  PERMANENT_NOTE,
  readRecords,
  readReversal,
  RECORDS_ONLY_NOTE,
  requestReversal,
  reversedMessage,
  trashLink,
  trashMessage,
  truncatedMessage,
  typedCount,
  type DependentRecords,
  type ReversalFailure,
  type ReversalView,
} from './import-reversal';
import { confirmKeyFor, type ConfirmKey } from './import-review';

function formatInstant(value: string): string {
  return new Date(value).toLocaleString('pt-BR');
}

/**
 * Reversal of a confirmed batch (US-080): the impact first, then an explicit
 * confirmation. It withdraws records from Seshat; nothing outside changes.
 */
export function BatchReversal({
  batchId,
}: Readonly<{ batchId: string }>): ReactNode {
  const id = useId();
  const [view, setView] = useState<ReversalView>({ kind: 'loading' });
  /** Names of the blocking entries; they arrive after the impact. */
  const [records, setRecords] = useState<DependentRecords>(new Map());
  const [refreshing, setRefreshing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reversing, setReversing] = useState(false);
  /** A refusal kept on screen even when the impact cannot be read again. */
  const [feedback, setFeedback] = useState<ReversalFailure | null>(null);
  /** A failure the owner can retry from the confirmation itself. */
  const [confirmError, setConfirmError] = useState<string | null>(null);
  /** Set once the owner acts: only then does a new view take the focus. */
  const actedRef = useRef(false);
  /** Closes the gap before the disabled button renders (double click). */
  const reversingRef = useRef(false);
  /** One key per batch version, reused after a lost response. */
  const keyRef = useRef<ConfirmKey | null>(null);
  const impactHeadingRef = useRef<HTMLHeadingElement>(null);
  const doneHeadingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const feedbackRef = useRef<HTMLParagraphElement>(null);
  const openConfirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    void readReversal(batchId).then((next) => {
      if (current) setView(next);
    });
    return () => {
      current = false;
    };
  }, [batchId]);

  useEffect(() => {
    if (view.kind !== 'impact') return undefined;
    let current = true;
    const controller = new AbortController();
    const limit = setTimeout(() => {
      controller.abort();
    }, DEPENDENT_RECORDS_TIME_LIMIT_MS);
    void readRecords(view.impact, controller.signal).then((next) => {
      clearTimeout(limit);
      if (current) setRecords(next);
    });
    return () => {
      current = false;
      clearTimeout(limit);
      controller.abort();
    };
  }, [view]);

  useEffect(() => {
    if (!actedRef.current) return;
    const target =
      view.kind === 'impact'
        ? impactHeadingRef.current
        : view.kind === 'reversed'
          ? doneHeadingRef.current
          : alertRef.current;
    target?.focus();
  }, [view]);

  useEffect(() => {
    if (feedback !== null) feedbackRef.current?.focus();
  }, [feedback, view]);

  const refresh = useCallback(
    async (failure: ReversalFailure | null): Promise<void> => {
      actedRef.current = true;
      setRefreshing(true);
      setConfirmOpen(false);
      setConfirmError(null);
      const next = await readReversal(batchId);
      setView(next);
      // A reversed or closed batch explains itself.
      setFeedback(
        next.kind === 'reversed' || next.kind === 'closed' ? null : failure,
      );
      setConfirmOpen(failure?.askAgain === true && next.kind === 'impact');
      setRefreshing(false);
    },
    [batchId],
  );

  async function reverse(
    batch: ImportBatch,
    confirmedCount: number,
  ): Promise<void> {
    if (reversingRef.current) return;
    reversingRef.current = true;
    actedRef.current = true;
    const key = confirmKeyFor(keyRef.current, batch.id, batch.version, () =>
      crypto.randomUUID(),
    );
    keyRef.current = key;
    setReversing(true);
    // What the previous attempt was refused for no longer describes this one.
    setFeedback(null);
    setConfirmError(null);
    const result = await requestReversal(
      batch.id,
      key.version,
      confirmedCount,
      key.key,
    );
    if (result.kind === 'reversed') {
      setConfirmOpen(false);
      setView({
        batch: result.outcome.batch,
        kind: 'reversed',
        outcome: result.outcome,
      });
    } else if (result.kind === 'refused') {
      setConfirmOpen(false);
      setView({ kind: result.refusal });
    } else if (result.failure.reload) {
      await refresh(result.failure);
    } else {
      setConfirmError(result.failure.message);
    }
    reversingRef.current = false;
    setReversing(false);
  }

  const edited =
    view.kind === 'impact'
      ? editedMessage(view.impact.entries.editedCount)
      : null;

  return (
    <div className="site-shell forecast-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/contas">Contas</Link>
        <Link href="/movimentacoes">Movimentações</Link>
        <Link href="/importacoes">Importações</Link>
        <Link href="/entrar">Minha sessão</Link>
        <Link href="/pesquisa">Pesquisar</Link>
      </header>
      <main
        className="accounts-page forecast-page import-page"
        id="main-content"
        tabIndex={-1}
      >
        <div className="accounts-heading">
          <span className="section-label">Seus registros</span>
          <h1>Reverter importação</h1>
          <p>
            Retire dos saldos todos os lançamentos de uma importação confirmada
            por engano. {RECORDS_ONLY_NOTE}
          </p>
        </div>

        {feedback !== null && (
          <p
            className="form-message error"
            ref={feedbackRef}
            role="alert"
            tabIndex={-1}
          >
            {feedback.message}
            {view.kind === 'impact' &&
              feedback.hint !== undefined &&
              ` ${feedback.hint}`}
          </p>
        )}
        {view.kind === 'loading' && <p role="status">Carregando o impacto…</p>}
        {view.kind === 'unavailable' && (
          <p ref={alertRef} role="alert" tabIndex={-1}>
            Não foi possível carregar a importação.{' '}
            <button
              disabled={refreshing}
              onClick={() => void refresh(feedback)}
              type="button"
            >
              {refreshing ? 'Carregando…' : 'Tentar novamente'}
            </button>
          </p>
        )}
        {view.kind === 'unauthorized' && (
          <p ref={alertRef} role="alert" tabIndex={-1}>
            Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> e
            abra esta página de novo para conferir a situação da importação.
          </p>
        )}
        {view.kind === 'forbidden' && (
          <p ref={alertRef} role="alert" tabIndex={-1}>
            Você não tem acesso a esta importação.
          </p>
        )}
        {view.kind === 'missing' && (
          <p ref={alertRef} role="alert" tabIndex={-1}>
            Importação não encontrada.{' '}
            <Link href="/importacoes">Voltar às importações</Link>
          </p>
        )}
        {view.kind === 'closed' && (
          <>
            <BatchSummary batch={view.batch} />
            <p ref={alertRef} role="alert" tabIndex={-1}>
              {closedMessage(view.batch)}{' '}
              <Link href="/importacoes">Voltar às importações</Link>
            </p>
          </>
        )}

        {view.kind === 'impact' && (
          <section aria-labelledby={`${id}-impact`}>
            <h2 id={`${id}-impact`} ref={impactHeadingRef} tabIndex={-1}>
              Impacto da reversão
            </h2>
            <BatchSummary batch={view.impact.batch} />
            <EntryCounts entries={view.impact.entries} />
            {canReverse(view.impact) ? (
              <>
                <p>
                  <strong>{impactMessage(view.impact.entries)}</strong>{' '}
                  {trashMessage(view.impact.entries.trashed)}
                </p>
                {edited !== null && (
                  <p className="form-message warning">{edited}</p>
                )}
                <p className="form-message warning">{PERMANENT_NOTE}</p>
                {confirmOpen ? (
                  <ReversalConfirmation
                    busy={reversing || refreshing}
                    error={confirmError}
                    impact={view.impact}
                    onCancel={() => {
                      setConfirmOpen(false);
                      setConfirmError(null);
                      requestAnimationFrame(() =>
                        openConfirmRef.current?.focus(),
                      );
                    }}
                    // A count typed for another impact does not carry over.
                    key={`${String(view.impact.batch.version)}-${String(view.impact.entries.toReverse)}`}
                    onConfirm={(count) =>
                      void reverse(view.impact.batch, count)
                    }
                    takeFocus={feedback === null}
                  />
                ) : (
                  <button
                    className="primary-action"
                    disabled={refreshing}
                    onClick={() => {
                      setFeedback(null);
                      setConfirmOpen(true);
                    }}
                    ref={openConfirmRef}
                    type="button"
                  >
                    Continuar para a confirmação
                  </button>
                )}
              </>
            ) : (
              <Dependencies
                impact={view.impact}
                records={records}
                onRefresh={() => void refresh(null)}
                refreshing={refreshing}
              />
            )}
          </section>
        )}

        {view.kind === 'reversed' && (
          <section aria-labelledby={`${id}-done`}>
            <h2 id={`${id}-done`} ref={doneHeadingRef} tabIndex={-1}>
              Importação revertida
            </h2>
            <p className="form-message" role="status">
              {view.outcome === null
                ? 'Esta importação está revertida.'
                : reversedMessage(view.outcome)}{' '}
              Os lançamentos dela não contam mais nos saldos.
            </p>
            <BatchSummary batch={view.batch} />
            <p className="field-note">
              A importação continua registrada para consulta. Para ter os
              lançamentos de novo, importe o arquivo outra vez.
            </p>
            <div className="account-filters">
              <Link href={`/contas/${view.batch.accountId}/movimentacoes`}>
                Ver o extrato da conta
              </Link>
              <Link href="/importacoes">Importar um arquivo</Link>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

function BatchSummary({ batch }: Readonly<{ batch: ImportBatch }>): ReactNode {
  return (
    <dl aria-label="Importação" className="import-summary">
      <div>
        <dt>Arquivo</dt>
        <dd>{batch.fileName}</dd>
      </div>
      <div>
        <dt>Situação</dt>
        <dd>{statusLabel(batch.status)}</dd>
      </div>
      {batch.confirmedAt !== null && (
        <div>
          <dt>Confirmada em</dt>
          <dd>{formatInstant(batch.confirmedAt)}</dd>
        </div>
      )}
      {batch.reversedAt !== null && (
        <div>
          <dt>Revertida em</dt>
          <dd>{formatInstant(batch.reversedAt)}</dd>
        </div>
      )}
    </dl>
  );
}

function EntryCounts({
  entries,
}: Readonly<{ entries: ImportReversalImpact['entries'] }>): ReactNode {
  return (
    <dl aria-label="Lançamentos da importação" className="import-summary">
      <div>
        <dt>Lançamentos</dt>
        <dd>{entries.totalCount}</dd>
      </div>
      <div>
        <dt>Ativos</dt>
        <dd>{entries.active}</dd>
      </div>
      <div>
        <dt>Arquivados</dt>
        <dd>{entries.archived}</dd>
      </div>
      <div>
        <dt>Na lixeira</dt>
        <dd>{entries.trashed}</dd>
      </div>
      {entries.eliminated > 0 && (
        <div>
          <dt>Já eliminados</dt>
          <dd>{entries.eliminated}</dd>
        </div>
      )}
    </dl>
  );
}

/** Why the batch cannot be reversed now; offers no reversal action. */
function Dependencies({
  impact,
  records,
  refreshing,
  onRefresh,
}: Readonly<{
  impact: ImportReversalImpact;
  records: DependentRecords;
  refreshing: boolean;
  onRefresh: () => void;
}>): ReactNode {
  const id = useId();
  const { accountId } = impact.batch;
  const truncated = truncatedMessage(impact.dependencies);
  const trash = trashLink(accountId);
  return (
    <section aria-labelledby={id} className="import-confirm">
      <h3 id={id}>O que impede a reversão</h3>
      <p>
        Esta importação não pode ser revertida agora: há registros feitos depois
        dela que dependem dos seus lançamentos. Nada foi alterado.
      </p>
      <ul className="import-dependencies">
        {dependencyGroups(impact).map((group) => (
          <li key={group.kind}>
            <h4>{group.title}</h4>
            <p>
              {group.reason} {group.resolution}
            </p>
            {group.whenTrashed !== null && (
              <p>
                {group.whenTrashed} <Link href={trash.href}>{trash.label}</Link>
              </p>
            )}
            <ul>
              {group.items.map((item) => {
                const link = dependencyLink(item, accountId, records);
                const text = dependencyText(item, records);
                return (
                  <li key={`${item.resourceId}-${item.entry?.id ?? 'account'}`}>
                    {text}.{' '}
                    <Link
                      aria-label={`${link.label}: ${text}`}
                      href={link.href}
                    >
                      {link.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
      {truncated !== null && <p className="field-note">{truncated}</p>}
      <div className="account-actions">
        <button
          aria-busy={refreshing}
          disabled={refreshing}
          onClick={onRefresh}
          type="button"
        >
          {refreshing ? 'Verificando…' : 'Verificar de novo'}
        </button>
      </div>
    </section>
  );
}

/**
 * Reinforced confirmation, as in the permanent elimination (RII-026): the
 * owner types how many entries go before the action is enabled.
 */
function ReversalConfirmation({
  impact,
  busy,
  error,
  takeFocus,
  onConfirm,
  onCancel,
}: Readonly<{
  impact: ImportReversalImpact;
  busy: boolean;
  error: string | null;
  /** False when a refusal reopened it: the refusal keeps the focus. */
  takeFocus: boolean;
  onConfirm: (count: number) => void;
  onCancel: () => void;
}>): ReactNode {
  const id = useId();
  const { toReverse } = impact.entries;
  const [typed, setTyped] = useState('');
  /** Enter was pressed on a count that does not match. */
  const [tried, setTried] = useState(false);
  const count = typedCount(typed, toReverse);
  const mismatch = countError(typed, toReverse, tried);
  /** Decided when it opens: a later change must not move the focus. */
  const [focusOnOpen] = useState(takeFocus);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (focusOnOpen) headingRef.current?.focus();
  }, [focusOnOpen]);

  useEffect(() => {
    if (error !== null) errorRef.current?.focus();
  }, [error]);

  return (
    <section aria-labelledby={`${id}-heading`} className="import-confirm">
      <h3 id={`${id}-heading`} ref={headingRef} tabIndex={-1}>
        Confirmar reversão
      </h3>
      <p>
        {impactMessage(impact.entries)} A reversão é definitiva. Se algo falhar,
        nada é revertido.
      </p>
      <div className="field">
        <label htmlFor={`${id}-count`}>
          Digite a quantidade de lançamentos a reverter ({toReverse}) para
          confirmar
        </label>
        <input
          aria-describedby={
            mismatch === null ? `${id}-hint` : `${id}-hint ${id}-mismatch`
          }
          aria-invalid={mismatch !== null}
          autoComplete="off"
          id={`${id}-count`}
          inputMode="numeric"
          onChange={(event) => {
            setTyped(event.target.value);
            setTried(false);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (busy) return;
            if (count === null) setTried(true);
            else onConfirm(count);
          }}
          // Not disabled while busy: the field would lose the focus.
          readOnly={busy}
          type="text"
          value={typed}
        />
        <p className="field-note" id={`${id}-hint`}>
          O botão de reverter é liberado quando a quantidade confere.
        </p>
        {mismatch !== null && (
          <p className="form-message error" id={`${id}-mismatch`} role="alert">
            {mismatch}
          </p>
        )}
      </div>
      {error !== null && (
        <p
          className="form-message error"
          ref={errorRef}
          role="alert"
          tabIndex={-1}
        >
          {error}
        </p>
      )}
      <div className="account-actions">
        <button
          aria-busy={busy}
          aria-describedby={count === null ? `${id}-hint` : undefined}
          aria-disabled={busy}
          className="primary-action"
          disabled={count === null}
          onClick={() => {
            if (count !== null && !busy) onConfirm(count);
          }}
          type="button"
        >
          {busy ? 'Revertendo…' : 'Reverter importação'}
        </button>
        <button disabled={busy} onClick={onCancel} type="button">
          Cancelar
        </button>
      </div>
    </section>
  );
}

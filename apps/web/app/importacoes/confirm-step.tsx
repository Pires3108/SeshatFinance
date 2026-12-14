'use client';

import { useEffect, useRef, type ReactNode } from 'react';

import type { ImportBatch, ImportSummary } from './import-contract';
import { ImportEffects } from './import-effects';
import {
  entriesLabel,
  rowsToRecord,
  skippedMessage,
  type ReviewControlIds,
} from './import-review';

type Props = Readonly<{
  batch: ImportBatch;
  summary: ImportSummary;
  ids: ReviewControlIds;
  accountName: (accountId: string) => string;
  /** A confirmation or a review call is in flight. */
  busy: boolean;
  /** True while the confirmation itself is in flight. */
  confirming: boolean;
  /** Why the batch cannot be confirmed now (confirmBlocker); null when it can. */
  blocker: string | null;
  error: string | null;
  onConfirm: () => void;
  onBack: () => void;
}>;

/**
 * Final summary before recording the batch (US-074), following the
 * preview → confirm pattern of the installment plan form. Confirming records
 * the user's declaration that these movements happened; it never initiates
 * a transaction anywhere else.
 */
export function ConfirmStep({
  batch,
  summary,
  ids,
  accountName,
  busy,
  confirming,
  blocker,
  error,
  onConfirm,
  onBack,
}: Props): ReactNode {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (error !== null) errorRef.current?.focus();
  }, [error]);

  return (
    <section aria-labelledby={ids.confirmHeading} className="import-confirm">
      <h3 id={ids.confirmHeading} ref={headingRef} tabIndex={-1}>
        Confirmar importação
      </h3>
      <p>
        Serão registrados <strong>{entriesLabel(rowsToRecord(summary))}</strong>{' '}
        em {accountName(batch.accountId)}.
        {summary.excluded > 0 &&
          ` ${
            summary.excluded === 1
              ? '1 linha excluída não será lançada.'
              : `${String(summary.excluded)} linhas excluídas não serão lançadas.`
          }`}
        {summary.duplicates.keptExisting > 0 &&
          ` ${skippedMessage(summary.duplicates.keptExisting, false)}`}
      </p>
      {summary.duplicates.exact + summary.duplicates.suspected > 0 && (
        <p className="field-note">
          Nenhum lançamento já registrado é alterado ou apagado: as decisões
          sobre duplicidades só escolhem se cada linha do arquivo é registrada.
        </p>
      )}
      <ImportEffects
        accountName={accountName}
        caption="Efeito no saldo ao confirmar"
        captionId={ids.confirmEffectsCaption}
        effects={summary.effects}
      />
      <p className="field-note">
        Confirmar registra os lançamentos como já ocorridos e atualiza o saldo
        da conta. Se algo falhar, nada é lançado.
      </p>
      {error !== null && (
        <p
          className="form-message error"
          id={ids.confirmError}
          ref={errorRef}
          role="alert"
          tabIndex={-1}
        >
          {error}
        </p>
      )}
      {blocker !== null && (
        <p className="form-message error" id={ids.confirmStepBlocker}>
          {blocker}
        </p>
      )}
      <div className="account-actions">
        <button
          aria-busy={confirming}
          aria-describedby={
            blocker === null ? undefined : ids.confirmStepBlocker
          }
          className="primary-action"
          disabled={busy || blocker !== null}
          onClick={onConfirm}
          type="button"
        >
          {confirming ? 'Confirmando…' : 'Confirmar importação'}
        </button>
        <button disabled={busy} onClick={onBack} type="button">
          Voltar à revisão
        </button>
      </div>
    </section>
  );
}

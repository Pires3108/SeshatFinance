'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { formatInstant } from '../seguranca/session-contract';
import type { ExportItem } from './export-contract';
import {
  deletionWarning,
  failureMessages,
  formatLabels,
  progressLabel,
  recordsLabel,
  selectionSummary,
  sizeLabel,
  statusLabels,
} from './export-messages';
import { canRepeat, isActive } from './export-request';

export type ExportAction = 'delete' | 'download' | 'repeat';

/** One export of the list, with what can be done in its current state. */
export function ExportCard({
  busy,
  item,
  onAction,
  position,
  privacyNoteId,
}: Readonly<{
  /** Actions in progress, in this export or in another. */
  busy: Readonly<Record<ExportAction, string | null>>;
  item: ExportItem;
  onAction: (action: ExportAction, item: ExportItem) => void;
  /** Keeps the button names distinct when format and time are the same. */
  position: string;
  privacyNoteId: string;
}>): ReactNode {
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const confirmRef = useRef<HTMLHeadingElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const requestedAt = formatInstant(item.requestedAt);
  const name = `exportação ${position}, pedida em ${requestedAt}`;
  const deleting = busy.delete === item.id;
  const downloading = busy.download === item.id;

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  function cancel(): void {
    if (deleting) return;
    setConfirming(false);
    deleteRef.current?.focus();
  }

  return (
    <li className="account-card">
      <h3>
        {formatLabels[item.format].name}{' '}
        <span className="session-current">{statusLabels[item.status]}</span>
      </h3>
      <dl className="session-times">
        <div>
          <dt>Pedida em</dt>
          <dd>
            <time dateTime={item.requestedAt}>{requestedAt}</time>
          </dd>
        </div>
        {item.status === 'done' && item.expiresAt !== null && (
          <div>
            <dt>Disponível até</dt>
            <dd>
              <time dateTime={item.expiresAt}>
                {formatInstant(item.expiresAt)}
              </time>
            </dd>
          </div>
        )}
        {item.status === 'done' && item.recordsTotal !== null && (
          <div>
            <dt>Conteúdo</dt>
            <dd>{recordsLabel(item.recordsTotal)}</dd>
          </div>
        )}
        {item.status === 'done' && item.sizeBytes !== null && (
          <div>
            <dt>Tamanho</dt>
            <dd>{sizeLabel(item.sizeBytes)}</dd>
          </div>
        )}
      </dl>
      {isActive(item) && (
        <p>
          {item.status === 'running' && item.recordsTotal !== null && (
            <progress
              aria-label={`Progresso da ${name}`}
              className="export-progress"
              max={Math.max(1, item.recordsTotal)}
              value={item.recordsWritten}
            />
          )}
          {progressLabel(item)}
        </p>
      )}
      {item.failureCode !== null && <p>{failureMessages[item.failureCode]}</p>}
      {item.status === 'expired' && (
        <p>
          O prazo de 24 horas terminou e o arquivo não está mais disponível.
        </p>
      )}
      <ul className="export-scope">
        {selectionSummary(item.selection).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="account-actions">
        {item.status === 'done' && (
          <button
            aria-describedby={privacyNoteId}
            aria-disabled={busy.download !== null}
            aria-label={`${downloading ? 'Baixando…' : 'Baixar'} ${name}`}
            onClick={() => {
              onAction('download', item);
            }}
            type="button"
          >
            {downloading ? 'Baixando…' : 'Baixar'}
          </button>
        )}
        {canRepeat(item) && (
          <button
            aria-disabled={busy.repeat !== null}
            aria-label={`Pedir de novo: ${name}`}
            onClick={() => {
              onAction('repeat', item);
            }}
            type="button"
          >
            Pedir de novo
          </button>
        )}
        <button
          aria-controls={confirming ? `${id}-confirm` : undefined}
          aria-disabled={busy.delete !== null}
          aria-expanded={confirming}
          aria-label={`Excluir ${name}`}
          onClick={() => {
            if (busy.delete === null) setConfirming(true);
          }}
          ref={deleteRef}
          type="button"
        >
          Excluir
        </button>
      </div>
      {confirming && (
        <div
          aria-describedby={`${id}-warning`}
          aria-labelledby={`${id}-title`}
          className="confirm-panel"
          id={`${id}-confirm`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') cancel();
          }}
          role="group"
        >
          <h4 id={`${id}-title`} ref={confirmRef} tabIndex={-1}>
            Excluir esta exportação?
          </h4>
          <p id={`${id}-warning`}>{deletionWarning(item)}</p>
          <div className="account-actions">
            <button
              aria-disabled={busy.delete !== null}
              onClick={() => {
                onAction('delete', item);
              }}
              type="button"
            >
              {deleting ? 'Excluindo…' : 'Sim, excluir'}
            </button>
            <button aria-disabled={deleting} onClick={cancel} type="button">
              Cancelar
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

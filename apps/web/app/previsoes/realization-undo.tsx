'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
  UNDO_CONFIRM,
  errorCodeOf,
  isOccurrenceDetail,
  occurrencePath,
  undoErrorOf,
  type OccurrenceDetail,
  type RealizationFailure,
} from './realization-presentation';

type Props = Readonly<{
  /** Unique prefix for the element ids of this control. */
  idPrefix: string;
  occurrenceId: string;
  /** The recorded entry this control undoes; a newer record is never undone. */
  transactionId: string;
  description: string;
  disabled?: boolean;
  onUndone: (detail: OccurrenceDetail | null) => void | Promise<void>;
  onReload: () => void;
}>;

type Version =
  | Readonly<{ ok: true; version: number }>
  | Readonly<{ ok: false; failure: RealizationFailure }>;

/**
 * The realization version to send in If-Match, read from the occurrence
 * right before undoing. It must still be the record the holder is looking
 * at (same entry): if the occurrence was undone and recorded again
 * elsewhere, the newer record is never undone from a stale row.
 */
async function currentVersion(
  occurrenceId: string,
  transactionId: string,
): Promise<Version> {
  const response = await fetch(occurrencePath(occurrenceId), {
    cache: 'no-store',
  });
  if (!response.ok)
    return {
      failure: undoErrorOf(response.status, await errorCodeOf(response)),
      ok: false,
    };
  const data: unknown = await response.json().catch(() => null);
  if (!isOccurrenceDetail(data))
    return { failure: undoErrorOf(503, undefined), ok: false };
  if (data.realization?.transactionId !== transactionId)
    return { failure: undoErrorOf(409, undefined), ok: false };
  return { ok: true, version: data.realization.version };
}

/**
 * "Desfazer registro" with an in-page confirmation: DELETE with If-Match on
 * the realization version. It only undoes the holder's record; nothing is
 * refunded or reversed outside the app.
 */
export function RealizationUndo({
  idPrefix,
  occurrenceId,
  transactionId,
  description,
  disabled = false,
  onUndone,
  onReload,
}: Props): ReactNode {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RealizationFailure | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const sending = useRef(false);

  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  function fail(next: RealizationFailure): void {
    setFailure(next);
    pendingFocus.current = `${idPrefix}-undo-error`;
  }

  async function undo(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const read = await currentVersion(occurrenceId, transactionId);
      if (!read.ok) {
        fail(read.failure);
        return;
      }
      const response = await fetch(
        `${occurrencePath(occurrenceId)}/realization`,
        {
          headers: { 'If-Match': String(read.version) },
          method: 'DELETE',
        },
      );
      if (response.ok) {
        const data: unknown = await response.json().catch(() => null);
        setAsking(false);
        await onUndone(isOccurrenceDetail(data) ? data : null);
        return;
      }
      fail(undoErrorOf(response.status, await errorCodeOf(response)));
    } catch {
      fail(undoErrorOf(503, undefined));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="realization-undo">
      <div className="account-actions">
        <button
          aria-controls={asking ? `${idPrefix}-undo-panel` : undefined}
          aria-expanded={asking}
          disabled={busy || disabled}
          id={`${idPrefix}-undo`}
          onClick={() => {
            setFailure(null);
            setAsking(true);
            pendingFocus.current = `${idPrefix}-undo-confirm`;
          }}
          type="button"
        >
          Desfazer registro
        </button>
      </div>
      {asking && (
        <div
          aria-labelledby={`${idPrefix}-undo-text`}
          className="confirm-panel"
          id={`${idPrefix}-undo-panel`}
          role="group"
        >
          <p id={`${idPrefix}-undo-text`}>
            Desfazer o registro de “{description}”? {UNDO_CONFIRM}
          </p>
          <div className="account-actions">
            <button
              disabled={busy}
              id={`${idPrefix}-undo-confirm`}
              onClick={() => void undo()}
              type="button"
            >
              Confirmar e desfazer registro
            </button>
            <button
              disabled={busy}
              onClick={() => {
                setAsking(false);
                setFailure(null);
                pendingFocus.current = `${idPrefix}-undo`;
              }}
              type="button"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}
      {busy && <p role="status">Desfazendo registro…</p>}
      {failure !== null && (
        <p
          className="form-message error"
          id={`${idPrefix}-undo-error`}
          role="alert"
          tabIndex={-1}
        >
          {failure.text}{' '}
          {failure.unauthorized === true && (
            <Link href="/entrar">Entrar novamente</Link>
          )}
          {failure.retry === true && (
            <button disabled={busy} onClick={() => void undo()} type="button">
              Tentar novamente
            </button>
          )}
          {failure.reload === true && (
            <button onClick={onReload} type="button">
              Recarregar
            </button>
          )}
        </p>
      )}
    </div>
  );
}

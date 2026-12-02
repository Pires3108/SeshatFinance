'use client';

import Link from 'next/link';
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import {
  DECISION_NOTE,
  DISCARD_CONFIRM,
  buildRescheduleOccurrenceBody,
  decisionErrorOf,
  decisionUndoneText,
  scheduledOnOf,
  defaultRescheduleOn,
  discardedText,
  rescheduleBounds,
  rescheduledText,
  undoDecisionErrorOf,
  undoDecisionLabel,
  type DecisionFailure,
  type DecisionKind,
} from './decision-presentation';
import {
  errorCodeOf,
  isOccurrenceDetail,
  occurrencePath,
  todayIn,
} from './realization-presentation';

/** A discard or reschedule the holder can still undo from the notice. */
export type UndoTarget = Readonly<{
  kind: DecisionKind;
  occurrenceId: string;
  description: string;
}>;

/** What changed, announced by the page; `undo` offers going back. */
export type Changed = Readonly<{ text: string; undo: UndoTarget | null }>;

type Attempt = Readonly<{ payload: string; key: string }>;

/** Id of the element to focus after the next render (initially `first`). */
function useFocusAfterRender(first: string | null = null): {
  current: string | null;
} {
  const pendingFocus = useRef<string | null>(first);
  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });
  return pendingFocus;
}

function FailureActions({
  busy,
  failure,
  onReload,
  retry,
}: Readonly<{
  busy: boolean;
  failure: DecisionFailure;
  onReload: () => void;
  retry: () => void;
}>): ReactNode {
  return (
    <>
      {failure.unauthorized === true && (
        <Link href="/entrar">Entrar novamente</Link>
      )}
      {failure.retry === true && (
        <button disabled={busy} onClick={retry} type="button">
          Tentar novamente
        </button>
      )}
      {failure.reload === true && (
        <button onClick={onReload} type="button">
          Recarregar
        </button>
      )}
    </>
  );
}

type PanelProps = Readonly<{
  kind: DecisionKind;
  /** Unique prefix for the element ids of this panel. */
  idPrefix: string;
  occurrence: Readonly<{
    id: string;
    description: string;
    scheduledOn: string;
    timeZone: string;
  }>;
  /** "Recorrência: Aluguel em 10/11/2026" — names it in labels. */
  label: string;
  onDone: (changed: Changed) => void;
  onCancel: () => void;
  onReload: () => void;
}>;

/**
 * "Descartar" (with a confirmation) or "Reagendar" (a new date) for one
 * recurrence occurrence (US-063). Neither writes an entry nor changes a
 * balance; one Idempotency-Key per panel opening and payload, so a retry of
 * the same submission is applied once.
 */
export function DecisionPanel({
  kind,
  idPrefix,
  occurrence,
  label,
  onDone,
  onCancel,
  onReload,
}: PanelProps): ReactNode {
  const today = todayIn(occurrence.timeZone);
  const bounds = rescheduleBounds(today);
  const [on, setOn] = useState(() =>
    defaultRescheduleOn(occurrence.scheduledOn, today),
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DecisionFailure | null>(null);
  const attempt = useRef<Attempt | null>(null);
  const sending = useRef(false);
  const pendingFocus = useFocusAfterRender(
    kind === 'discard' ? `${idPrefix}-confirm` : `${idPrefix}-date`,
  );

  function keyFor(payload: string): string {
    if (attempt.current?.payload !== payload)
      attempt.current = { key: crypto.randomUUID(), payload };
    return attempt.current.key;
  }

  function fail(next: DecisionFailure): void {
    setFailure(next);
    pendingFocus.current =
      next.field === true ? `${idPrefix}-date` : `${idPrefix}-error`;
  }

  async function send(): Promise<void> {
    if (sending.current) return;
    let payload = '{}';
    if (kind === 'reschedule') {
      const built = buildRescheduleOccurrenceBody(on);
      if (!built.ok) {
        fail({ field: true, text: built.text });
        return;
      }
      payload = JSON.stringify(built.body);
    }
    sending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await fetch(`${occurrencePath(occurrence.id)}/${kind}`, {
        body: payload,
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': keyFor(payload),
        },
        method: 'POST',
      });
      if (response.ok) {
        const saved: unknown = await response.json().catch(() => null);
        const undo: UndoTarget = {
          description: occurrence.description,
          kind,
          occurrenceId: occurrence.id,
        };
        if (isOccurrenceDetail(saved))
          onDone({
            text:
              kind === 'discard'
                ? discardedText(occurrence.description)
                : rescheduledText(occurrence.description, saved.scheduledOn),
            undo,
          });
        else
          onDone({
            text: 'O pedido foi enviado, mas a resposta veio incompleta. Confira a previsão.',
            undo: null,
          });
        return;
      }
      fail(
        decisionErrorOf(
          kind,
          response.status,
          await errorCodeOf(response),
          today,
        ),
      );
    } catch {
      fail(decisionErrorOf(kind, 503, undefined, today));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function submit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    void send();
  }

  const fieldFailure = failure?.field === true ? failure : null;
  const generalFailure =
    failure !== null && failure.field !== true ? failure : null;
  const title =
    kind === 'discard' ? `Descartar: ${label}` : `Reagendar: ${label}`;

  return (
    <form
      aria-label={title}
      className="account-form realization-panel"
      noValidate
      onSubmit={submit}
    >
      <p className="account-note">{DECISION_NOTE}</p>
      {kind === 'discard' ? (
        <p id={`${idPrefix}-text`}>
          Descartar “{occurrence.description}”? {DISCARD_CONFIRM}
        </p>
      ) : (
        <>
          <label htmlFor={`${idPrefix}-date`}>Nova data</label>
          <input
            aria-describedby={
              fieldFailure === null
                ? `${idPrefix}-hint`
                : `${idPrefix}-hint ${idPrefix}-date-error`
            }
            aria-invalid={fieldFailure === null ? undefined : true}
            aria-required="true"
            disabled={busy}
            id={`${idPrefix}-date`}
            max={bounds.max}
            min={bounds.min}
            onChange={(event) => {
              setOn(event.target.value);
              if (fieldFailure !== null) setFailure(null);
            }}
            type="date"
            value={on}
          />
          <p className="account-note" id={`${idPrefix}-hint`}>
            De hoje até 12 meses à frente. A recorrência não muda: só esta
            ocorrência passa para a nova data.
          </p>
          {fieldFailure !== null && (
            <p
              className="form-message error"
              id={`${idPrefix}-date-error`}
              role="alert"
            >
              {fieldFailure.text}
            </p>
          )}
        </>
      )}
      <div className="account-actions">
        <button
          aria-describedby={kind === 'discard' ? `${idPrefix}-text` : undefined}
          disabled={busy}
          id={`${idPrefix}-confirm`}
          type="submit"
        >
          {kind === 'discard'
            ? 'Confirmar descarte'
            : 'Confirmar reagendamento'}
        </button>
        <button disabled={busy} onClick={onCancel} type="button">
          Cancelar
        </button>
      </div>
      {busy && (
        <p role="status">
          {kind === 'discard' ? 'Descartando…' : 'Reagendando…'}
        </p>
      )}
      {generalFailure !== null && (
        <p
          className="form-message error"
          id={`${idPrefix}-error`}
          role="alert"
          tabIndex={-1}
        >
          {generalFailure.text}{' '}
          <FailureActions
            busy={busy}
            failure={generalFailure}
            onReload={onReload}
            retry={() => void send()}
          />
        </p>
      )}
    </form>
  );
}

type UndoProps = Readonly<{
  idPrefix: string;
  target: UndoTarget;
  disabled?: boolean;
  onUndone: (changed: Changed) => void;
  onReload: () => void;
}>;

/**
 * "Desfazer descarte" / "Desfazer reagendamento": reads the current decision
 * version and sends it in If-Match, so a newer decision made elsewhere is
 * never undone from a stale screen. The occurrence goes back to its
 * original date; nothing else changes.
 */
export function DecisionUndo({
  idPrefix,
  target,
  disabled = false,
  onUndone,
  onReload,
}: UndoProps): ReactNode {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<DecisionFailure | null>(null);
  const sending = useRef(false);
  const pendingFocus = useFocusAfterRender();
  const state = target.kind === 'discard' ? 'discarded' : 'rescheduled';

  function fail(next: DecisionFailure): void {
    setFailure(next);
    pendingFocus.current = `${idPrefix}-undo-error`;
  }

  async function undo(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    const path = occurrencePath(target.occurrenceId);
    try {
      const read = await fetch(path, { cache: 'no-store' });
      if (!read.ok) {
        fail(
          undoDecisionErrorOf(
            target.kind,
            read.status,
            await errorCodeOf(read),
          ),
        );
        return;
      }
      const detail: unknown = await read.json().catch(() => null);
      if (!isOccurrenceDetail(detail)) {
        fail(undoDecisionErrorOf(target.kind, 503, undefined));
        return;
      }
      if (detail.decision?.state !== state) {
        fail(
          undoDecisionErrorOf(
            target.kind,
            404,
            target.kind === 'discard'
              ? 'FORECAST_OCCURRENCE_NOT_DISCARDED'
              : 'FORECAST_OCCURRENCE_NOT_RESCHEDULED',
          ),
        );
        return;
      }
      const response = await fetch(`${path}/${target.kind}`, {
        headers: { 'If-Match': String(detail.decision.version) },
        method: 'DELETE',
      });
      if (response.ok) {
        const body: unknown = await response.json().catch(() => null);
        onUndone({
          text: decisionUndoneText(
            target.kind,
            target.description,
            scheduledOnOf(body),
          ),
          undo: null,
        });
        return;
      }
      fail(
        undoDecisionErrorOf(
          target.kind,
          response.status,
          await errorCodeOf(response),
        ),
      );
    } catch {
      fail(undoDecisionErrorOf(target.kind, 503, undefined));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const label = undoDecisionLabel(target.kind);
  return (
    <span className="decision-undo">
      <button
        aria-label={`${label}: ${target.description}`}
        className="table-action"
        disabled={busy || disabled}
        id={`${idPrefix}-undo`}
        onClick={() => void undo()}
        type="button"
      >
        {label}
      </button>
      {busy && <span role="status"> Desfazendo…</span>}
      {failure !== null && (
        <span
          className="form-message error"
          id={`${idPrefix}-undo-error`}
          role="alert"
          tabIndex={-1}
        >
          {failure.text}{' '}
          <FailureActions
            busy={busy}
            failure={failure}
            onReload={onReload}
            retry={() => void undo()}
          />
        </span>
      )}
    </span>
  );
}

/**
 * The page announcement after recording, discarding or rescheduling, with
 * the undo of a discard or reschedule right next to it.
 */
export function ChangeNotice({
  id,
  notice,
  onUndone,
  onReload,
}: Readonly<{
  id: string;
  notice: Changed;
  onUndone: (changed: Changed) => void;
  onReload: () => void;
}>): ReactNode {
  return (
    <div className="change-notice">
      <p className="form-message" id={id} role="status" tabIndex={-1}>
        {notice.text}
      </p>
      {notice.undo !== null && (
        <DecisionUndo
          idPrefix={`${id}-decision`}
          onReload={onReload}
          onUndone={onUndone}
          target={notice.undo}
        />
      )}
    </div>
  );
}

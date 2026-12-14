'use client';

import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import {
  savedDecisionReason,
  type ImportDuplicateDecision,
  type ImportRow,
} from './import-contract';
import {
  candidateLabel,
  checkDecisionReason,
  comparisonLines,
  decisionHints,
  decisionLabels,
  duplicateDecisions,
  DUPLICATE_REASON_MAX_LENGTH,
  type ReviewControlIds,
} from './import-review';

type Props = Readonly<{
  row: ImportRow;
  currencyCode: string;
  scale: number;
  ids: ReviewControlIds;
  busy: boolean;
  onSave: (
    decision: ImportDuplicateDecision,
    reason: string | null,
  ) => Promise<void>;
  onCancel: () => void;
}>;

/**
 * Side by side comparison of a suspicious row and the record it may repeat
 * (US-075). Nothing is discarded automatically: the holder chooses, and can
 * change the choice until the batch is confirmed. Deciding never changes the
 * existing entry and posts nothing (INV-030, INV-031). Imported and recorded
 * text is rendered as plain text.
 */
export function DuplicateReview({
  row,
  currencyCode,
  scale,
  ids,
  busy,
  onSave,
  onCancel,
}: Props): ReactNode {
  const [choice, setChoice] = useState<ImportDuplicateDecision | null>(
    row.duplicate?.decision ?? null,
  );
  const [reason, setReason] = useState(() =>
    row.duplicate === null ? '' : (savedDecisionReason(row.duplicate) ?? ''),
  );
  const [choiceError, setChoiceError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const { duplicate } = row;
  if (duplicate === null) return null;
  const { candidate } = duplicate.evidence;
  const other = candidateLabel(candidate);
  const lines = comparisonLines(row, currencyCode, scale);

  async function submit(
    event: SyntheticEvent<HTMLFormElement, SubmitEvent>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const checked = checkDecisionReason(reason);
    if (choice === null) {
      setChoiceError('Escolha o que fazer com esta linha.');
      formRef.current
        ?.querySelector<HTMLElement>(
          `#${CSS.escape(ids.decideOption(duplicateDecisions[0] ?? 'keep_existing'))}`,
        )
        ?.focus();
      return;
    }
    if (!checked.ok) {
      setReasonError(checked.message);
      formRef.current
        ?.querySelector<HTMLElement>(`#${CSS.escape(ids.decideReason)}`)
        ?.focus();
      return;
    }
    await onSave(choice, checked.reason);
  }

  return (
    <section
      aria-labelledby={ids.decideHeading}
      className="import-row-edit import-duplicate"
    >
      <h3 id={ids.decideHeading} ref={headingRef} tabIndex={-1}>
        Comparar linha {row.rowNumber}
      </h3>
      <p>
        {duplicate.status === 'exact'
          ? `Esta linha tem o mesmo identificador externo de: ${other}.`
          : `Esta linha parece repetir: ${other}.`}{' '}
        Nada é descartado automaticamente: escolha o que fazer. Você pode mudar
        a decisão até confirmar a importação.
      </p>
      {/* Outside the scroll region so the label is never clipped. */}
      <p className="import-rows-label" id={ids.decideCaption}>
        Linha {row.rowNumber} do arquivo comparada com: {other}
      </p>
      <div
        aria-labelledby={ids.decideCaption}
        className="table-scroll"
        role="region"
        tabIndex={0}
      >
        <table
          aria-labelledby={ids.decideCaption}
          className="stack-table import-compare"
        >
          <thead>
            <tr>
              <th scope="col">Campo</th>
              <th scope="col">Linha {row.rowNumber} do arquivo</th>
              <th scope="col">{other}</th>
              <th scope="col">Comparação</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr
                className={line.matched ? 'import-compare-match' : undefined}
                key={line.field}
              >
                <th data-label="Campo" scope="row">
                  {line.label}
                </th>
                <td data-label={`Linha ${String(row.rowNumber)} do arquivo`}>
                  <span
                    className={
                      line.field === 'amount' || line.field === 'occurredOn'
                        ? 'import-amount'
                        : undefined
                    }
                  >
                    {line.incoming}
                  </span>
                </td>
                <td data-label={other}>
                  <span
                    className={
                      line.field === 'amount' || line.field === 'occurredOn'
                        ? 'import-amount'
                        : undefined
                    }
                  >
                    {line.existing}
                  </span>
                </td>
                <td data-label="Comparação">
                  {line.matched ? (
                    <strong>Coincide (critério da regra)</strong>
                  ) : !line.compared ? (
                    'Não comparado'
                  ) : line.incoming === line.existing ? (
                    'Igual'
                  ) : (
                    'Diferente'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form
        className="account-form"
        noValidate
        onSubmit={(event) => void submit(event)}
        ref={formRef}
      >
        <fieldset
          aria-describedby={choiceError === null ? undefined : ids.decideStatus}
          className="import-radios"
        >
          <legend>O que fazer com a linha {row.rowNumber}?</legend>
          {duplicateDecisions.map((decision) => (
            <div className="import-decision" key={decision}>
              <label htmlFor={ids.decideOption(decision)}>
                <input
                  checked={choice === decision}
                  id={ids.decideOption(decision)}
                  name={ids.decideHeading}
                  onChange={() => {
                    setChoice(decision);
                    setChoiceError(null);
                  }}
                  type="radio"
                  value={decision}
                />{' '}
                <span>
                  <strong>{decisionLabels[decision]}</strong>
                  <span className="field-note">{decisionHints[decision]}</span>
                </span>
              </label>
            </div>
          ))}
        </fieldset>
        {choiceError !== null && (
          <p className="form-message error" id={ids.decideStatus}>
            {choiceError}
          </p>
        )}
        <div className="field">
          <label htmlFor={ids.decideReason}>Motivo (opcional)</label>
          <textarea
            aria-describedby={
              reasonError === null
                ? ids.decideReasonHint
                : `${ids.decideReasonHint} ${ids.decideReasonError}`
            }
            aria-invalid={reasonError !== null}
            id={ids.decideReason}
            onChange={(event) => {
              setReason(event.target.value);
              setReasonError(null);
            }}
            rows={2}
            value={reason}
          />
          <p className="field-note" id={ids.decideReasonHint}>
            Até {DUPLICATE_REASON_MAX_LENGTH} caracteres. Fica registrado com a
            decisão.
          </p>
          {reasonError !== null && (
            <p className="form-message error" id={ids.decideReasonError}>
              {reasonError}
            </p>
          )}
        </div>
        <div className="account-actions">
          <button aria-busy={busy} disabled={busy} type="submit">
            {busy ? 'Salvando…' : 'Salvar decisão'}
          </button>
          <button disabled={busy} onClick={onCancel} type="button">
            Cancelar
          </button>
        </div>
      </form>
    </section>
  );
}

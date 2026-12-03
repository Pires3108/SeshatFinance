'use client';

import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import { dayBefore } from '../forecast-presentation';
import { parseDecimalInput } from '../recorrencias/recurrence-presentation';
import {
  isScenarioRecurrence,
  recurrenceLabels,
  type Scenario,
  type ScenarioOccurrence,
  type ScenarioRevision,
} from './scenario-presentation';

export type HypothesisChange = Required<Omit<ScenarioRevision, 'version'>>;

export function ScenarioHypothesisForm({
  occurrence,
  scenario,
  busy,
  onSave,
  onCancel,
}: Readonly<{
  occurrence: ScenarioOccurrence;
  scenario: Scenario;
  busy: boolean;
  onSave: (change: HypothesisChange) => Promise<void>;
  onCancel: () => void;
}>): ReactNode {
  const [error, setError] = useState('');
  const amountInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    amountInput.current?.focus();
  }, []);

  function submit(event: SyntheticEvent<HTMLFormElement, SubmitEvent>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const rawAmount = form.get('amount');
    const amount =
      typeof rawAmount === 'string' ? parseDecimalInput(rawAmount) : null;
    const scheduledOn = form.get('scheduledOn');
    const recurrence = form.get('recurrence');
    if (
      amount === null ||
      !/^\d{1,1000}(?:\.\d{1,18})?$/u.test(amount) ||
      (amount.split('.')[1]?.length ?? 0) > occurrence.currencyMinorUnitScale
    ) {
      setError(
        `Informe um valor positivo com até ${String(occurrence.currencyMinorUnitScale)} casas decimais.`,
      );
      amountInput.current?.focus();
      return;
    }
    if (
      typeof scheduledOn !== 'string' ||
      scheduledOn < scenario.from ||
      scheduledOn >= scenario.to ||
      !isScenarioRecurrence(recurrence)
    ) {
      setError(
        'Escolha uma data dentro do período do cenário e uma recorrência válida.',
      );
      return;
    }
    setError('');
    void onSave({
      amount,
      scheduledOn,
      recurrence,
      present: form.has('present'),
    });
  }

  return (
    <form
      aria-label={`Editar hipótese de ${occurrence.description}`}
      className="account-form"
      onSubmit={submit}
    >
      <fieldset className="scenario-fields" disabled={busy}>
        <legend>{occurrence.description}</legend>
        <label>
          Valor ({occurrence.currencyCode})
          <input
            autoComplete="off"
            defaultValue={occurrence.amount.replace('.', ',')}
            inputMode="decimal"
            name="amount"
            ref={amountInput}
            required
          />
        </label>
        <label>
          Data prevista
          <input
            defaultValue={occurrence.scheduledOn}
            min={scenario.from}
            max={dayBefore(scenario.to)}
            name="scheduledOn"
            required
            type="date"
          />
        </label>
        <label>
          Recorrência
          <select defaultValue={occurrence.recurrence} name="recurrence">
            {Object.entries(recurrenceLabels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="scenario-checkbox">
          <input
            defaultChecked={occurrence.present}
            name="present"
            type="checkbox"
          />
          Incluir na simulação
        </label>
        {error !== '' && (
          <p className="form-message error" role="alert">
            {error}
          </p>
        )}
        <div className="account-actions">
          <button type="submit">
            {busy ? 'Salvando…' : 'Salvar hipótese'}
          </button>
          <button type="button" onClick={onCancel}>
            Cancelar edição
          </button>
        </div>
      </fieldset>
    </form>
  );
}

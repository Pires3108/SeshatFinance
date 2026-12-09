'use client';

import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import type { ImportRow } from './import-contract';
import {
  editDraftFromRow,
  serverEditErrors,
  validateEditDraft,
  type EditDraft,
  type EditErrors,
  type EditField,
  type EditValues,
  type ReviewControlIds,
} from './import-review';

type Props = Readonly<{
  row: ImportRow;
  currencyCode: string;
  scale: number;
  ids: ReviewControlIds;
  busy: boolean;
  onSave: (values: EditValues) => Promise<void>;
  onCancel: () => void;
}>;

const fieldOrder: readonly EditField[] = [
  'occurredOn',
  'kind',
  'amount',
  'description',
  'counterpartyName',
];

/**
 * Correction of one staged row (US-074). Saving only revalidates the row in
 * the preview: it never posts an entry or changes a balance (INV-030).
 * Category is not editable here by design.
 */
export function RowEditForm({
  row,
  currencyCode,
  scale,
  ids,
  busy,
  onSave,
  onCancel,
}: Props): ReactNode {
  const [draft, setDraft] = useState<EditDraft>(() => editDraftFromRow(row));
  const [errors, setErrors] = useState<EditErrors>(() =>
    serverEditErrors(row.errors),
  );
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  function change(field: EditField, value: string): void {
    setDraft((current) => ({ ...current, [field]: value }));
    setErrors((current) => {
      if (current[field] === undefined) return current;
      return Object.fromEntries(
        Object.entries(current).filter(([key]) => key !== field),
      );
    });
  }

  function focusFirstError(found: EditErrors): void {
    const first = fieldOrder.find((field) => found[field] !== undefined);
    if (first === undefined) return;
    const target = formRef.current?.querySelector<HTMLElement>(
      `#${CSS.escape(ids.editField(first))}`,
    );
    target?.focus();
  }

  async function submit(
    event: SyntheticEvent<HTMLFormElement, SubmitEvent>,
  ): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const checked = validateEditDraft(draft, scale);
    if (!checked.ok) {
      setErrors(checked.errors);
      focusFirstError(checked.errors);
      return;
    }
    await onSave(checked.values);
  }

  const described = (field: EditField): string | undefined =>
    errors[field] === undefined ? undefined : ids.editError(field);

  const errorText = (field: EditField): ReactNode =>
    errors[field] === undefined ? null : (
      <p className="form-message error" id={ids.editError(field)}>
        {errors[field]}
      </p>
    );

  return (
    <section aria-labelledby={ids.editHeading} className="import-row-edit">
      <h3 id={ids.editHeading} ref={headingRef} tabIndex={-1}>
        Corrigir linha {row.rowNumber}
      </h3>
      <p className="field-note">
        A correção vale só para esta prévia: nada é lançado até você confirmar a
        importação. A categoria não é editada aqui.
      </p>
      <form
        className="account-form"
        noValidate
        onSubmit={(event) => void submit(event)}
        ref={formRef}
      >
        <div className="field">
          <label htmlFor={ids.editField('occurredOn')}>Data</label>
          <input
            aria-describedby={described('occurredOn')}
            aria-invalid={errors.occurredOn !== undefined}
            id={ids.editField('occurredOn')}
            onChange={(event) => {
              change('occurredOn', event.target.value);
            }}
            required
            type="date"
            value={draft.occurredOn}
          />
          {errorText('occurredOn')}
        </div>
        <div className="field">
          <label htmlFor={ids.editField('kind')}>Tipo</label>
          <select
            aria-describedby={described('kind')}
            aria-invalid={errors.kind !== undefined}
            id={ids.editField('kind')}
            onChange={(event) => {
              change('kind', event.target.value);
            }}
            required
            value={draft.kind}
          >
            <option value="">Escolha o tipo</option>
            <option value="income">Receita</option>
            <option value="expense">Despesa</option>
          </select>
          {errorText('kind')}
        </div>
        <div className="field">
          <label htmlFor={ids.editField('amount')}>
            Valor ({currencyCode})
          </label>
          <input
            aria-describedby={described('amount')}
            aria-invalid={errors.amount !== undefined}
            autoComplete="off"
            id={ids.editField('amount')}
            inputMode="decimal"
            onChange={(event) => {
              change('amount', event.target.value);
            }}
            placeholder="1.234,56"
            required
            value={draft.amount}
          />
          {errorText('amount')}
        </div>
        <div className="field">
          <label htmlFor={ids.editField('description')}>Descrição</label>
          <input
            aria-describedby={described('description')}
            aria-invalid={errors.description !== undefined}
            autoComplete="off"
            id={ids.editField('description')}
            onChange={(event) => {
              change('description', event.target.value);
            }}
            required
            value={draft.description}
          />
          {errorText('description')}
        </div>
        <div className="field">
          <label htmlFor={ids.editField('counterpartyName')}>
            Contraparte (opcional)
          </label>
          <input
            aria-describedby={described('counterpartyName')}
            aria-invalid={errors.counterpartyName !== undefined}
            autoComplete="off"
            id={ids.editField('counterpartyName')}
            onChange={(event) => {
              change('counterpartyName', event.target.value);
            }}
            value={draft.counterpartyName}
          />
          {errorText('counterpartyName')}
        </div>
        <div className="account-actions">
          <button aria-busy={busy} disabled={busy} type="submit">
            {busy ? 'Salvando…' : 'Salvar linha'}
          </button>
          <button disabled={busy} onClick={onCancel} type="button">
            Cancelar
          </button>
        </div>
      </form>
    </section>
  );
}

'use client';

import { useId, useState, type ReactNode } from 'react';

import type {
  ImportInspection,
  ImportMappingTemplate,
} from './import-contract';
import {
  columnLetter,
  columnOptionLabel,
  dateFormatLabels,
  decimalConventionLabels,
  fieldLabels,
  fieldsFor,
  mappingControlIds,
  MAX_COLUMNS,
  requiredFieldsFor,
  type AmountMode,
  type DateFormat,
  type DecimalConvention,
  type MappingDraft,
  type MappingField,
  type MappingIssue,
} from './import-mapping';

type Sheet = ImportInspection['sheets'][number];

export type TemplateFeedback = Readonly<{
  kind: 'error' | 'success';
  text: string;
}>;

type Props = Readonly<{
  inspection: ImportInspection;
  draft: MappingDraft;
  issues: readonly MappingIssue[];
  templates: readonly ImportMappingTemplate[];
  templatesState: 'loading' | 'ready' | 'unavailable';
  appliedTemplateName: string | null;
  templateFeedback: TemplateFeedback | null;
  savingTemplate: boolean;
  busy: boolean;
  onChange: (draft: MappingDraft) => void;
  onApplyTemplate: (templateId: string) => void;
  onSaveTemplate: (name: string) => Promise<boolean>;
  onRetryTemplates: () => void;
}>;

export function currentSheet(
  inspection: ImportInspection,
  draft: MappingDraft,
): Sheet | undefined {
  return (
    inspection.sheets.find((sheet) => sheet.name === draft.sheet) ??
    inspection.sheets[0]
  );
}

function columnCount(sheet: Sheet | undefined): number {
  if (sheet === undefined) return 0;
  return Math.min(
    MAX_COLUMNS,
    Math.max(
      sheet.columns.length,
      ...sheet.sampleRows.map((row) => row.length),
    ),
  );
}

/**
 * Step 2 (US-073): map the columns of a CSV or XLSX file to the canonical
 * fields, with the sample rows to check the choice against.
 */
export function MappingStep({
  inspection,
  draft,
  issues,
  templates,
  templatesState,
  appliedTemplateName,
  templateFeedback,
  savingTemplate,
  busy,
  onChange,
  onApplyTemplate,
  onSaveTemplate,
  onRetryTemplates,
}: Props): ReactNode {
  const ids = mappingControlIds(useId());
  const [chosenTemplate, setChosenTemplate] = useState('');
  const [saving, setSaving] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const sheet = currentSheet(inspection, draft);
  const count = columnCount(sheet);
  const isXlsx = inspection.format === 'xlsx';
  const fields = fieldsFor(draft.amountMode);
  const required = requiredFieldsFor(draft.amountMode);
  const matching = templates.filter(
    (template) => template.format === inspection.format,
  );
  const issueOf = (field: MappingIssue['field']): string | undefined =>
    issues.find((issue) => issue.field === field)?.message;
  const formatLabel = inspection.format.toUpperCase();

  function setColumn(field: MappingField, value: string): void {
    onChange({ ...draft, columns: { ...draft.columns, [field]: value } });
  }

  const headerIssue = issueOf('headerRow');

  return (
    <div className="import-mapping">
      <fieldset className="import-fieldset" disabled={busy}>
        <legend>Modelos de mapeamento</legend>
        {templatesState === 'loading' && (
          <p role="status">Carregando modelos…</p>
        )}
        {templatesState === 'unavailable' && (
          <p role="alert">
            Não foi possível carregar os modelos.{' '}
            <button onClick={onRetryTemplates} type="button">
              Tentar novamente
            </button>
          </p>
        )}
        {templatesState === 'ready' && matching.length === 0 && (
          <p className="field-note">
            Nenhum modelo salvo para arquivos {formatLabel}.
          </p>
        )}
        {templatesState === 'ready' && matching.length > 0 && (
          <div className="import-inline">
            <label htmlFor={ids.template}>Modelo salvo</label>
            <select
              id={ids.template}
              onChange={(event) => {
                setChosenTemplate(event.target.value);
              }}
              value={chosenTemplate}
            >
              <option value="">Escolha um modelo</option>
              {matching.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </select>
            <button
              disabled={chosenTemplate === '' || busy}
              onClick={() => {
                onApplyTemplate(chosenTemplate);
              }}
              type="button"
            >
              Aplicar modelo
            </button>
          </div>
        )}
        {appliedTemplateName !== null && (
          <p className="field-note">
            Mapeamento do modelo “{appliedTemplateName}”.
          </p>
        )}
        {!saving ? (
          <button
            className="table-action"
            disabled={busy}
            onClick={() => {
              setSaving(true);
            }}
            type="button"
          >
            Salvar como modelo
          </button>
        ) : (
          <div className="import-inline">
            <label htmlFor={ids.templateName}>Nome do modelo</label>
            <input
              autoComplete="off"
              id={ids.templateName}
              maxLength={80}
              onChange={(event) => {
                setTemplateName(event.target.value);
              }}
              value={templateName}
            />
            <button
              disabled={savingTemplate || templateName.trim() === ''}
              onClick={() => {
                void onSaveTemplate(templateName.trim()).then((saved) => {
                  if (saved) {
                    setSaving(false);
                    setTemplateName('');
                  }
                });
              }}
              type="button"
            >
              {savingTemplate ? 'Salvando…' : 'Salvar modelo'}
            </button>
            <button
              disabled={savingTemplate}
              onClick={() => {
                setSaving(false);
              }}
              type="button"
            >
              Cancelar
            </button>
          </div>
        )}
        {templateFeedback !== null && (
          <p
            className={
              templateFeedback.kind === 'error'
                ? 'form-message error'
                : 'form-message'
            }
            role={templateFeedback.kind === 'error' ? 'alert' : 'status'}
          >
            {templateFeedback.text}
          </p>
        )}
      </fieldset>

      <fieldset className="import-fieldset account-form" disabled={busy}>
        <legend>Colunas do arquivo</legend>
        {isXlsx && inspection.sheets.length > 0 && (
          <>
            <label htmlFor={ids.sheet}>Planilha</label>
            <select
              id={ids.sheet}
              onChange={(event) => {
                onChange({ ...draft, sheet: event.target.value });
              }}
              value={sheet?.name ?? ''}
            >
              {inspection.sheets.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </select>
          </>
        )}
        <label htmlFor={ids.headerRow}>Linha do cabeçalho</label>
        <input
          aria-describedby={
            headerIssue === undefined
              ? ids.headerRowNote
              : `${ids.headerRowNote} ${ids.headerRowError}`
          }
          aria-invalid={headerIssue !== undefined}
          id={ids.headerRow}
          inputMode="numeric"
          max={100}
          min={1}
          onChange={(event) => {
            onChange({ ...draft, headerRow: event.target.value });
          }}
          type="number"
          value={draft.headerRow}
        />
        <p className="field-note" id={ids.headerRowNote}>
          As linhas abaixo dela são lidas como lançamentos. Os nomes das colunas
          na lista vêm da linha 1.
        </p>
        {headerIssue !== undefined && (
          <p className="form-message error" id={ids.headerRowError}>
            {headerIssue}
          </p>
        )}

        <fieldset className="import-radios">
          <legend>Como o valor aparece no arquivo</legend>
          {(
            [
              ['single', 'Uma coluna de valor'],
              ['split', 'Colunas separadas de débito e crédito'],
            ] as const satisfies readonly (readonly [AmountMode, string])[]
          ).map(([mode, label]) => (
            <label key={mode}>
              <input
                checked={draft.amountMode === mode}
                name={ids.amountMode}
                onChange={() => {
                  onChange({ ...draft, amountMode: mode });
                }}
                type="radio"
                value={mode}
              />{' '}
              {label}
            </label>
          ))}
        </fieldset>

        {fields.map((field) => {
          const issue = issueOf(field);
          const isRequired = required.includes(field);
          return (
            <div className="import-field" key={field}>
              <label htmlFor={ids.column(field)}>
                {fieldLabels[field]}
                {isRequired ? ' (obrigatório)' : ' (opcional)'}
              </label>
              <select
                aria-describedby={
                  issue === undefined ? undefined : ids.columnError(field)
                }
                aria-invalid={issue !== undefined}
                aria-required={isRequired}
                id={ids.column(field)}
                onChange={(event) => {
                  setColumn(field, event.target.value);
                }}
                value={draft.columns[field]}
              >
                <option value="">
                  {isRequired ? 'Escolha a coluna' : 'Não usar'}
                </option>
                {Array.from({ length: count }, (_, index) => (
                  <option key={index} value={String(index)}>
                    {columnOptionLabel(index, sheet?.columns[index] ?? '')}
                  </option>
                ))}
              </select>
              {issue !== undefined && (
                <p className="form-message error" id={ids.columnError(field)}>
                  {issue}
                </p>
              )}
            </div>
          );
        })}

        <label htmlFor={ids.decimalConvention}>Separador decimal</label>
        <select
          id={ids.decimalConvention}
          onChange={(event) => {
            onChange({
              ...draft,
              decimalConvention: event.target.value as DecimalConvention,
            });
          }}
          value={draft.decimalConvention}
        >
          {Object.entries(decimalConventionLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <label htmlFor={ids.dateFormat}>Formato da data</label>
        <select
          id={ids.dateFormat}
          onChange={(event) => {
            onChange({
              ...draft,
              dateFormat: event.target.value as DateFormat,
            });
          }}
          value={draft.dateFormat}
        >
          {Object.entries(dateFormatLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </fieldset>

      {sheet !== undefined && count > 0 && (
        <>
          {/* Outside the scroll region so the label wraps at narrow widths. */}
          <p className="import-sample-label" id={ids.sample}>
            Amostra do arquivo: linha 1 e as primeiras linhas seguintes
          </p>
          <div
            aria-labelledby={ids.sample}
            className="table-scroll"
            role="region"
            tabIndex={0}
          >
            <table aria-labelledby={ids.sample} className="import-sample">
              <thead>
                <tr>
                  {Array.from({ length: count }, (_, index) => (
                    <th key={index} scope="col">
                      {columnLetter(index)}
                      {(sheet.columns[index] ?? '') === ''
                        ? ''
                        : `: ${sheet.columns[index] ?? ''}`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sheet.sampleRows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {Array.from({ length: count }, (_, index) => (
                      <td key={index}>{row[index] ?? ''}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

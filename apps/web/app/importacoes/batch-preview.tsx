'use client';

import {
  useEffect,
  useId,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';

import type { ImportBatchDetails, ImportRow } from './import-contract';
import { ImportEffects } from './import-effects';
import {
  failureMessage,
  rowErrorMessage,
  statusLabel,
} from './import-messages';
import {
  appliedColumns,
  dateFormatLabels,
  decimalConventionLabels,
} from './import-mapping';
import {
  formatCivilDate,
  formatImportAmount,
  kindLabel,
} from './import-presentation';
import {
  needsReview,
  remainingMessage,
  type EditValues,
  type ReviewControlIds,
} from './import-review';
import { RowEditForm } from './row-edit-form';

export type ReviewFeedback = Readonly<{
  kind: 'success' | 'error';
  text: string;
  /** Move focus to the message (errors, saves); a toggle keeps its button. */
  focus: boolean;
}>;

export const ROWS_PAGE_SIZE = 50;

type Props = Readonly<{
  details: ImportBatchDetails;
  offset: number;
  loadingRows: boolean;
  onPage: (offset: number) => void;
  /** Header names of the mapped sheet, from the inspection (row 1). */
  columnNames: readonly string[];
  /** Name of the saved template the batch was staged with, when known. */
  templateName: string | null;
  ids: ReviewControlIds;
  accountName: (accountId: string) => string;
  /**
   * A review call (edit, exclude, include) or the confirmation is in flight:
   * row actions wait for it.
   */
  reviewBusy: boolean;
  feedback: ReviewFeedback | null;
  feedbackRef: RefObject<HTMLParagraphElement | null>;
  editingRowId: string | null;
  /** Bumped when a save leaves the row invalid: the form shows the API's findings. */
  editRevision: number;
  onStartEdit: (rowId: string) => void;
  onCancelEdit: () => void;
  onSaveRow: (row: ImportRow, values: EditValues) => Promise<void>;
  onToggleExclusion: (row: ImportRow) => Promise<void>;
  onlyNeedingReview: boolean;
  onFilterChange: (only: boolean) => void;
}>;

function templateLabel(
  templateId: string | null,
  templateName: string | null,
): string {
  if (templateId === null) return 'Nenhum (mapeamento manual)';
  return templateName ?? 'Modelo salvo';
}

function rowState(row: ImportRow): string {
  if (row.excluded) return 'Excluída';
  if (row.errors.length > 0) return 'Com problemas';
  return row.edited ? 'Válida (corrigida)' : 'Válida';
}

/**
 * Step 3 (US-073, US-074): the staged rows. While the batch is in preview,
 * each row can be corrected, excluded or included again; none of it posts
 * to the ledger (INV-030). Imported text is rendered as plain text.
 */
export function BatchPreview({
  details,
  offset,
  loadingRows,
  onPage,
  columnNames,
  templateName,
  ids,
  accountName,
  reviewBusy,
  feedback,
  feedbackRef,
  editingRowId,
  editRevision,
  onStartEdit,
  onCancelEdit,
  onSaveRow,
  onToggleExclusion,
  onlyNeedingReview,
  onFilterChange,
}: Props): ReactNode {
  const summaryId = useId();
  const { batch, rows, summary } = details;
  const { mapping } = batch;
  const reviewable = batch.status === 'preview';
  const first = rows.totalCount === 0 ? 0 : offset + 1;
  const last = Math.min(offset + rows.items.length, rows.totalCount);
  const pageNeedingReview = rows.items.filter(needsReview).length;
  const shown = onlyNeedingReview ? rows.items.filter(needsReview) : rows.items;
  const page = Math.floor(offset / ROWS_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(rows.totalCount / ROWS_PAGE_SIZE));
  const editing =
    editingRowId === null
      ? undefined
      : rows.items.find((row) => row.id === editingRowId);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  /** Row whose "Corrigir" button gets focus back once the form closes. */
  const returnFocusTo = useRef<string | null>(null);

  useEffect(() => {
    if (editingRowId !== null || returnFocusTo.current === null) return;
    editButtons.current.get(returnFocusTo.current)?.focus();
    returnFocusTo.current = null;
  }, [editingRowId]);

  return (
    <>
      {batch.status !== 'confirmed' && (
        <p className="form-message warning">
          Nada foi lançado ainda: a prévia não altera saldos.
        </p>
      )}
      <dl className="import-summary">
        <div>
          <dt>Arquivo</dt>
          <dd>{batch.fileName}</dd>
        </div>
        <div>
          <dt>Formato</dt>
          <dd>{batch.format.toUpperCase()}</dd>
        </div>
        <div>
          <dt>Situação</dt>
          <dd>{statusLabel(batch.status)}</dd>
        </div>
        <div>
          <dt>Linhas</dt>
          <dd>{summary.rows}</dd>
        </div>
        <div>
          <dt>Válidas</dt>
          <dd>{summary.valid}</dd>
        </div>
        <div>
          <dt>Com problemas</dt>
          <dd>{summary.invalid}</dd>
        </div>
        <div>
          <dt>Excluídas</dt>
          <dd>{summary.excluded}</dd>
        </div>
      </dl>
      {batch.status !== 'failed' && (
        <section
          aria-labelledby={ids.summaryHeading}
          className="import-mapping-summary"
        >
          <h3 id={ids.summaryHeading}>Efeito previsto</h3>
          <p className="field-note">
            Considera só as linhas válidas incluídas. Linhas excluídas ou com
            problemas não entram.
          </p>
          <ImportEffects
            accountName={accountName}
            caption="Efeito previsto por conta e moeda"
            captionId={ids.effectsCaption}
            effects={summary.effects}
          />
        </section>
      )}
      {mapping !== null && (
        <section aria-labelledby={summaryId} className="import-mapping-summary">
          <h3 id={summaryId}>Mapeamento aplicado</h3>
          <dl className="import-summary">
            {batch.format === 'xlsx' && (
              <div>
                <dt>Planilha</dt>
                <dd>{mapping.sheet ?? 'Primeira planilha'}</dd>
              </div>
            )}
            <div>
              <dt>Linha do cabeçalho</dt>
              <dd>{mapping.headerRow}</dd>
            </div>
            <div>
              <dt>Separador decimal</dt>
              <dd>{decimalConventionLabels[mapping.decimalConvention]}</dd>
            </div>
            <div>
              <dt>Formato da data</dt>
              <dd>{dateFormatLabels[mapping.dateFormat]}</dd>
            </div>
            <div>
              <dt>Modelo</dt>
              <dd>{templateLabel(batch.mappingTemplateId, templateName)}</dd>
            </div>
          </dl>
          <ul aria-label="Colunas mapeadas">
            {appliedColumns(mapping, columnNames).map((pair) => (
              <li key={pair.field}>
                {pair.fieldLabel}: {pair.columnLabel}
              </li>
            ))}
          </ul>
        </section>
      )}
      {batch.status === 'failed' && (
        <p className="form-message error" role="alert">
          {failureMessage(batch.failureCode)}
        </p>
      )}
      {rows.totalCount === 0 && !loadingRows && batch.status !== 'failed' && (
        <p role="status">Nenhuma linha nesta importação.</p>
      )}
      {rows.totalCount > 0 && (
        <>
          <p
            aria-live="polite"
            className={
              summary.invalid > 0 ? 'form-message error' : 'form-message'
            }
            id={ids.remaining}
          >
            {remainingMessage(summary.invalid)}
            {summary.invalid > 0 &&
              ` Nesta página: ${String(pageNeedingReview)}.`}
          </p>
          <div className="field import-filter">
            <label htmlFor={ids.filter}>
              <input
                aria-describedby={ids.remaining}
                checked={onlyNeedingReview}
                id={ids.filter}
                onChange={(event) => {
                  onFilterChange(event.target.checked);
                }}
                type="checkbox"
              />{' '}
              Mostrar só linhas com problemas a resolver
            </label>
          </div>
          {feedback !== null && (
            <p
              className={
                feedback.kind === 'error'
                  ? 'form-message error'
                  : 'form-message'
              }
              ref={feedbackRef}
              role={feedback.kind === 'error' ? 'alert' : 'status'}
              tabIndex={-1}
            >
              {feedback.text}
            </p>
          )}
          {onlyNeedingReview && pageNeedingReview === 0 && (
            <p className="field-note">
              {summary.invalid > 0
                ? 'Nenhuma linha com problemas nesta página. Use as páginas abaixo para ver as demais.'
                : 'Nenhuma linha com problemas a resolver.'}
            </p>
          )}
          {/* Outside the scroll region so the label is never clipped. */}
          <p className="import-rows-label" id={ids.rowsCaption}>
            Linhas da prévia ({first}–{last} de {rows.totalCount})
            {onlyNeedingReview &&
              `, mostrando ${String(shown.length)} com problemas`}
          </p>
          <div
            aria-labelledby={ids.rowsCaption}
            className="table-scroll"
            role="region"
            tabIndex={0}
          >
            <table
              aria-labelledby={ids.rowsCaption}
              className="stack-table import-rows"
            >
              <thead>
                <tr>
                  <th scope="col">Linha</th>
                  <th scope="col">Situação</th>
                  <th scope="col">Data</th>
                  <th scope="col">Descrição</th>
                  <th scope="col">Tipo</th>
                  <th scope="col">Valor</th>
                  <th scope="col">Identificador externo</th>
                  <th scope="col">Contraparte</th>
                  <th scope="col">Problemas</th>
                  {reviewable && (
                    <th className="import-row-actions-cell" scope="col">
                      Ações
                    </th>
                  )}
                </tr>
              </thead>
              <tbody aria-busy={loadingRows}>
                {shown.map((row) => (
                  <tr
                    className={row.excluded ? 'import-row-excluded' : undefined}
                    key={row.id}
                  >
                    <th data-label="Linha" scope="row">
                      {row.rowNumber}
                    </th>
                    <td data-label="Situação">{rowState(row)}</td>
                    <td data-label="Data">
                      <span className="import-amount">
                        {formatCivilDate(row.occurredOn)}
                      </span>
                    </td>
                    <td data-label="Descrição">{row.description ?? '—'}</td>
                    <td data-label="Tipo">{kindLabel(row.kind)}</td>
                    <td data-label="Valor">
                      <span className="import-amount">
                        {formatImportAmount(
                          row.amount,
                          batch.currencyCode,
                          batch.currencyMinorUnitScale,
                        )}
                      </span>
                    </td>
                    <td data-label="Identificador externo">
                      {row.externalId ?? '—'}
                    </td>
                    <td data-label="Contraparte">
                      {row.counterpartyName ?? '—'}
                    </td>
                    <td data-label="Problemas">
                      {row.errors.length === 0 ? (
                        'Nenhum'
                      ) : (
                        <ul className="import-row-errors">
                          {row.errors.map((error) => (
                            <li key={`${error.field}-${error.code}`}>
                              {rowErrorMessage(error, reviewable)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    {reviewable && (
                      <td
                        className="import-row-actions-cell"
                        data-label="Ações"
                      >
                        <div className="import-row-actions">
                          {!row.excluded && (
                            <button
                              aria-disabled={reviewBusy}
                              aria-expanded={editingRowId === row.id}
                              aria-label={`Corrigir linha ${String(row.rowNumber)}`}
                              onClick={() => {
                                if (!reviewBusy) onStartEdit(row.id);
                              }}
                              ref={(element) => {
                                if (element === null)
                                  editButtons.current.delete(row.id);
                                else editButtons.current.set(row.id, element);
                              }}
                              type="button"
                            >
                              Corrigir
                            </button>
                          )}
                          <button
                            aria-disabled={reviewBusy}
                            aria-label={
                              row.excluded
                                ? `Incluir de novo a linha ${String(row.rowNumber)}`
                                : `Excluir a linha ${String(row.rowNumber)} da importação`
                            }
                            onClick={() => {
                              if (!reviewBusy) void onToggleExclusion(row);
                            }}
                            type="button"
                          >
                            {row.excluded ? 'Incluir de novo' : 'Excluir'}
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.totalCount > ROWS_PAGE_SIZE && (
            <nav aria-label="Páginas da prévia" className="account-filters">
              <button
                disabled={loadingRows || offset === 0}
                onClick={() => {
                  onPage(Math.max(0, offset - ROWS_PAGE_SIZE));
                }}
                type="button"
              >
                Linhas anteriores
              </button>
              <span>
                Página {page} de {pages}
              </span>
              <button
                disabled={loadingRows || last >= rows.totalCount}
                onClick={() => {
                  onPage(offset + ROWS_PAGE_SIZE);
                }}
                type="button"
              >
                Próximas linhas
              </button>
            </nav>
          )}
          {reviewable && editing !== undefined && (
            <RowEditForm
              busy={reviewBusy}
              currencyCode={batch.currencyCode}
              ids={ids}
              key={`${editing.id}-${String(editRevision)}`}
              onCancel={() => {
                returnFocusTo.current = editing.id;
                onCancelEdit();
              }}
              onSave={(values) => onSaveRow(editing, values)}
              row={editing}
              scale={batch.currencyMinorUnitScale}
            />
          )}
        </>
      )}
    </>
  );
}

'use client';

import {
  useEffect,
  useId,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';

import { DuplicateReview } from './duplicate-review';
import {
  savedDecisionReason,
  type ImportBatchDetails,
  type ImportDuplicateDecision,
  type ImportRow,
} from './import-contract';
import { ImportEffects } from './import-effects';
import {
  balanceCheckMessage,
  bankTemplateMessage,
  documentNotices,
  failureMessage,
  invoiceMessage,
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
  candidateLabel,
  duplicateStateLabel,
  matchesFilter,
  needsDecision,
  needsReview,
  remainingMessage,
  skippedMessage,
  undecidedMessage,
  type EditValues,
  type ReviewControlIds,
  type RowFilter,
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
  /** Row whose duplicate comparison is open (US-075). */
  decidingRowId: string | null;
  onStartDecide: (rowId: string) => void;
  onCancelDecide: () => void;
  onDecide: (
    row: ImportRow,
    decision: ImportDuplicateDecision,
    reason: string | null,
  ) => Promise<void>;
  filter: RowFilter;
  onFilterChange: (filter: RowFilter) => void;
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
  if (row.duplicate?.decision === 'keep_existing')
    return 'Mantida a existente: não será lançada';
  if (needsDecision(row)) return 'Possível duplicidade: a decidir';
  return row.edited ? 'Válida (corrigida)' : 'Válida';
}

/** "mostrando 2 com problemas", "mostrando 1 duplicidade a decidir". */
function filterLabel(filter: RowFilter, count: number): string {
  const parts = [
    ...(filter.problems ? ['com problemas'] : []),
    ...(filter.undecided
      ? [
          count === 1
            ? 'com duplicidade a decidir'
            : 'com duplicidades a decidir',
        ]
      : []),
  ];
  return parts.length === 0
    ? ''
    : `, mostrando ${String(count)} ${parts.join(' e ')}`;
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
  decidingRowId,
  onStartDecide,
  onCancelDecide,
  onDecide,
  filter,
  onFilterChange,
}: Props): ReactNode {
  const summaryId = useId();
  const noticesId = useId();
  const { batch, rows, summary } = details;
  const { mapping } = batch;
  const { bankTemplate } = batch;
  const balanceCheck =
    bankTemplate === null ? null : balanceCheckMessage(bankTemplate);
  const invoice =
    bankTemplate === null || batch.status !== 'preview'
      ? null
      : invoiceMessage(bankTemplate);
  const notices =
    batch.document === null ? [] : documentNotices(batch.document);
  const reviewable = batch.status === 'preview';
  const first = rows.totalCount === 0 ? 0 : offset + 1;
  const last = Math.min(offset + rows.items.length, rows.totalCount);
  const pageNeedingReview = rows.items.filter(needsReview).length;
  const pageUndecided = rows.items.filter(needsDecision).length;
  const filtering = filter.problems || filter.undecided;
  const shown = rows.items.filter((row) => matchesFilter(row, filter));
  const { duplicates } = summary;
  const hasDuplicates =
    duplicates.exact + duplicates.suspected > 0 ||
    rows.items.some((row) => row.duplicate !== null);
  const page = Math.floor(offset / ROWS_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(rows.totalCount / ROWS_PAGE_SIZE));
  const editing =
    editingRowId === null
      ? undefined
      : rows.items.find((row) => row.id === editingRowId);
  const deciding =
    decidingRowId === null
      ? undefined
      : rows.items.find((row) => row.id === decidingRowId);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const decideButtons = useRef(new Map<string, HTMLButtonElement>());
  /** Row whose "Corrigir" button gets focus back once the form closes. */
  const returnFocusTo = useRef<string | null>(null);
  /** Row whose "Comparar" button gets focus back once the comparison closes. */
  const returnDecideFocusTo = useRef<string | null>(null);

  useEffect(() => {
    if (editingRowId !== null || returnFocusTo.current === null) return;
    editButtons.current.get(returnFocusTo.current)?.focus();
    returnFocusTo.current = null;
  }, [editingRowId]);

  useEffect(() => {
    if (decidingRowId !== null || returnDecideFocusTo.current === null) return;
    decideButtons.current.get(returnDecideFocusTo.current)?.focus();
    returnDecideFocusTo.current = null;
  }, [decidingRowId]);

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
        {batch.document !== null && (
          <div>
            <dt>Páginas</dt>
            <dd>{batch.document.pageCount}</dd>
          </div>
        )}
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
        {hasDuplicates && (
          <>
            <div>
              <dt>Possíveis duplicidades</dt>
              <dd>{duplicates.exact + duplicates.suspected}</dd>
            </div>
            <div>
              <dt>Mantidas como existentes</dt>
              <dd>{duplicates.keptExisting}</dd>
            </div>
          </>
        )}
      </dl>
      {bankTemplate !== null && (
        <p
          className={
            bankTemplate.status === 'layout_changed'
              ? 'form-message warning'
              : 'form-message'
          }
        >
          {bankTemplateMessage(bankTemplate)}
        </p>
      )}
      {invoice !== null && <p className="form-message warning">{invoice}</p>}
      {balanceCheck !== null && (
        <p
          className={
            bankTemplate?.balanceCheck.result === 'mismatched'
              ? 'form-message warning'
              : 'form-message'
          }
        >
          {balanceCheck}
        </p>
      )}
      {notices.length > 0 && (
        <div className="form-message warning">
          <p id={noticesId}>
            Confira estas páginas no extrato antes de confirmar. Pode haver
            lançamentos que não foram lidos:
          </p>
          <ul aria-labelledby={noticesId}>
            {notices.map((notice) => (
              <li key={notice}>{notice}</li>
            ))}
          </ul>
        </div>
      )}
      {batch.status !== 'failed' && (
        <section
          aria-labelledby={ids.summaryHeading}
          className="import-mapping-summary"
        >
          <h3 id={ids.summaryHeading}>Efeito previsto</h3>
          <p className="field-note">
            Considera só as linhas válidas incluídas. Linhas excluídas, com
            problemas ou mantidas como existentes não entram.
          </p>
          {duplicates.keptExisting > 0 && (
            <p className="field-note">
              {skippedMessage(duplicates.keptExisting, false)}
            </p>
          )}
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
                checked={filter.problems}
                id={ids.filter}
                onChange={(event) => {
                  onFilterChange({ ...filter, problems: event.target.checked });
                }}
                type="checkbox"
              />{' '}
              Mostrar só linhas com problemas a resolver
            </label>
          </div>
          {hasDuplicates && (
            <>
              <p
                aria-live="polite"
                className={
                  duplicates.undecided > 0
                    ? 'form-message error'
                    : 'form-message'
                }
                id={ids.undecided}
              >
                {undecidedMessage(duplicates.undecided)}
                {duplicates.undecided > 0 &&
                  ` Nesta página: ${String(pageUndecided)}.`}
              </p>
              <div className="field import-filter">
                <label htmlFor={ids.duplicateFilter}>
                  <input
                    aria-describedby={ids.undecided}
                    checked={filter.undecided}
                    id={ids.duplicateFilter}
                    onChange={(event) => {
                      onFilterChange({
                        ...filter,
                        undecided: event.target.checked,
                      });
                    }}
                    type="checkbox"
                  />{' '}
                  Mostrar só duplicidades a decidir
                </label>
              </div>
            </>
          )}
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
          {filter.problems && !filter.undecided && pageNeedingReview === 0 && (
            <p className="field-note">
              {summary.invalid > 0
                ? 'Nenhuma linha com problemas nesta página. Use as páginas abaixo para ver as demais.'
                : 'Nenhuma linha com problemas a resolver.'}
            </p>
          )}
          {filter.undecided && !filter.problems && pageUndecided === 0 && (
            <p className="field-note">
              {duplicates.undecided > 0
                ? 'Nenhuma duplicidade a decidir nesta página. Use as páginas abaixo para ver as demais.'
                : 'Nenhuma duplicidade a decidir.'}
            </p>
          )}
          {filter.problems && filter.undecided && shown.length === 0 && (
            <p className="field-note">
              Nenhuma linha nesta página tem problemas e duplicidade a decidir
              ao mesmo tempo.
            </p>
          )}
          {/* Outside the scroll region so the label is never clipped. */}
          <p className="import-rows-label" id={ids.rowsCaption}>
            Linhas da prévia ({first}–{last} de {rows.totalCount})
            {filtering && filterLabel(filter, shown.length)}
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
                    <td className="import-row-state" data-label="Situação">
                      <StateCell reviewable={reviewable} row={row} />
                    </td>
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
                    {reviewable && (
                      <td
                        className="import-row-actions-cell"
                        data-label="Ações"
                      >
                        <div className="import-row-actions">
                          {!row.excluded && row.duplicate !== null && (
                            <button
                              aria-disabled={reviewBusy}
                              aria-expanded={decidingRowId === row.id}
                              aria-label={
                                row.duplicate.decision === null
                                  ? `Comparar e decidir a linha ${String(row.rowNumber)}`
                                  : `Comparar e rever a decisão da linha ${String(row.rowNumber)}`
                              }
                              onClick={() => {
                                if (!reviewBusy) onStartDecide(row.id);
                              }}
                              ref={(element) => {
                                if (element === null)
                                  decideButtons.current.delete(row.id);
                                else decideButtons.current.set(row.id, element);
                              }}
                              type="button"
                            >
                              Comparar
                            </button>
                          )}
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
          {reviewable && deciding?.duplicate != null && !deciding.excluded && (
            <DuplicateReview
              busy={reviewBusy}
              currencyCode={batch.currencyCode}
              ids={ids}
              key={deciding.id}
              onCancel={() => {
                returnDecideFocusTo.current = deciding.id;
                onCancelDecide();
              }}
              onSave={(decision, reason) =>
                onDecide(deciding, decision, reason)
              }
              row={deciding}
              scale={batch.currencyMinorUnitScale}
            />
          )}
        </>
      )}
    </>
  );
}

/**
 * The row's situation in one compact cell (GuardianGate A-01, US-075): the
 * state, then the duplicate suspicion (compared record, saved reason) and
 * the problems, so the table fits from 1024px without a hidden column.
 */
function StateCell({
  row,
  reviewable,
}: Readonly<{ row: ImportRow; reviewable: boolean }>): ReactNode {
  const { duplicate } = row;
  const duplicateState = duplicateStateLabel(row);
  const reason = duplicate === null ? null : savedDecisionReason(duplicate);
  const state = rowState(row);
  return (
    <>
      <span className="import-row-state-label">{state}</span>
      {row.extraction !== null && (
        <span className="field-note">
          Página {row.extraction.page} do PDF.
          {row.extraction.confidence !== 'high' &&
            !row.edited &&
            ' Leitura incerta: confira com o extrato.'}
        </span>
      )}
      {duplicate !== null && duplicateState !== null && (
        <span className="field-note">
          {duplicateState === state ? '' : `${duplicateState}. `}
          Comparada com: {candidateLabel(duplicate.evidence.candidate)}.
          {duplicate.decision !== null && reason !== null && (
            <> Motivo: {reason}</>
          )}
        </span>
      )}
      {row.errors.length > 0 && (
        <ul aria-label="Problemas" className="import-row-errors">
          {row.errors.map((error) => (
            <li key={`${error.field}-${error.code}`}>
              {rowErrorMessage(error, reviewable)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

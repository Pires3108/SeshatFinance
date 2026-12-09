'use client';

import type { ReactNode } from 'react';

import type { ImportBatchDetails } from './import-contract';
import {
  failureMessage,
  rowErrorMessage,
  statusLabel,
} from './import-messages';
import {
  formatCivilDate,
  formatImportAmount,
  kindLabel,
} from './import-presentation';

export const ROWS_PAGE_SIZE = 50;

type Props = Readonly<{
  details: ImportBatchDetails;
  offset: number;
  loadingRows: boolean;
  onPage: (offset: number) => void;
}>;

/**
 * Step 3 (US-073): the staged rows, read-only. Imported text is rendered as
 * plain text; nothing here posts to the ledger (INV-030).
 */
export function BatchPreview({
  details,
  offset,
  loadingRows,
  onPage,
}: Props): ReactNode {
  const { batch, rows } = details;
  const first = rows.totalCount === 0 ? 0 : offset + 1;
  const last = Math.min(offset + rows.items.length, rows.totalCount);
  return (
    <>
      <p className="form-message warning">
        Nada foi lançado ainda: a prévia não altera saldos.
      </p>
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
          <dd>{batch.totals.rows}</dd>
        </div>
        <div>
          <dt>Válidas</dt>
          <dd>{batch.totals.valid}</dd>
        </div>
        <div>
          <dt>Com problemas</dt>
          <dd>{batch.totals.invalid}</dd>
        </div>
      </dl>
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
          <div
            aria-labelledby="import-rows-caption"
            className="table-scroll"
            role="region"
            tabIndex={0}
          >
            <table className="stack-table">
              <caption id="import-rows-caption">
                Linhas da prévia ({first}–{last} de {rows.totalCount})
              </caption>
              <thead>
                <tr>
                  <th scope="col">Linha</th>
                  <th scope="col">Data</th>
                  <th scope="col">Descrição</th>
                  <th scope="col">Tipo</th>
                  <th scope="col">Valor</th>
                  <th scope="col">Identificador externo</th>
                  <th scope="col">Problemas</th>
                </tr>
              </thead>
              <tbody aria-busy={loadingRows}>
                {rows.items.map((row) => (
                  <tr key={row.id}>
                    <th data-label="Linha" scope="row">
                      {row.rowNumber}
                    </th>
                    <td data-label="Data">{formatCivilDate(row.occurredOn)}</td>
                    <td data-label="Descrição">{row.description ?? '—'}</td>
                    <td data-label="Tipo">{kindLabel(row.kind)}</td>
                    <td data-label="Valor">
                      {formatImportAmount(
                        row.amount,
                        batch.currencyCode,
                        batch.currencyMinorUnitScale,
                      )}
                    </td>
                    <td data-label="Identificador externo">
                      {row.externalId ?? '—'}
                    </td>
                    <td data-label="Problemas">
                      {row.errors.length === 0 ? (
                        'Nenhum'
                      ) : (
                        <ul className="import-row-errors">
                          {row.errors.map((error) => (
                            <li key={`${error.field}-${error.code}`}>
                              {rowErrorMessage(error)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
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
        </>
      )}
    </>
  );
}

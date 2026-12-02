'use client';

import Link from 'next/link';
import { Fragment, useEffect, useRef, type ReactNode } from 'react';

import {
  isDecidable,
  rescheduledFromText,
  type StatusLabel,
} from './decision-presentation';
import {
  occurrenceDateText,
  sourceText,
  type ForecastOccurrence,
} from './forecast-presentation';
import {
  DecisionPanel,
  DecisionUndo,
  type Changed,
} from './occurrence-decision';
import { RealizationForm } from './realization-form';
import { realizationPrefix } from './realization-presentation';
import { formatAmount } from './recorrencias/recurrence-presentation';

export type PanelAction = 'realize' | 'discard' | 'reschedule';
export type Panel = Readonly<{ id: string; action: PanelAction }> | null;

/**
 * Shared by every occurrence list of the page: at most one panel is open,
 * and what changed is announced once, by the page.
 */
export type Acting = Readonly<{
  panel: Panel;
  setPanel: (panel: Panel) => void;
  changed: (changed: Changed) => void;
  reload: () => void;
}>;

const buttonSuffix: Readonly<Record<PanelAction, string>> = {
  discard: 'discard',
  realize: 'open',
  reschedule: 'reschedule',
};

type Props = Readonly<{
  items: readonly ForecastOccurrence[];
  statusOf: (item: ForecastOccurrence) => StatusLabel;
  acting: Acting;
}>;

/**
 * Table rows of occurrences with "Registrar que aconteceu" and, for
 * recurrence occurrences, "Descartar" and "Reagendar" (US-062, US-063).
 * The status is always written ("Vencida", "Previsto"), never color only.
 */
export function OccurrenceRows({ items, statusOf, acting }: Props): ReactNode {
  const pendingFocus = useRef<string | null>(null);

  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  function close(id: string, action: PanelAction): void {
    pendingFocus.current = `${realizationPrefix(id)}-${buttonSuffix[action]}`;
    acting.setPanel(null);
  }

  function toggle(id: string, action: PanelAction): void {
    if (acting.panel?.id === id && acting.panel.action === action)
      close(id, action);
    else acting.setPanel({ action, id });
  }

  return (
    <>
      {items.map((item) => {
        const prefix = realizationPrefix(item.id);
        const label = `${sourceText(item)} em ${occurrenceDateText(item)}`;
        const open = acting.panel?.id === item.id ? acting.panel.action : null;
        const busy = acting.panel !== null && open === null;
        const status = statusOf(item);
        const moved = rescheduledFromText(item);
        const decidable = isDecidable(item);
        const actionButton = (action: PanelAction, text: string): ReactNode => (
          <button
            aria-controls={open === action ? `${prefix}-panel` : undefined}
            aria-expanded={open === action}
            aria-label={`${text}: ${label}`}
            className="table-action"
            disabled={busy || (open !== null && open !== action)}
            id={`${prefix}-${buttonSuffix[action]}`}
            onClick={() => {
              toggle(item.id, action);
            }}
            type="button"
          >
            {text}
          </button>
        );
        return (
          <Fragment key={item.id}>
            <tr className={status.alert ? 'occurrence-overdue' : undefined}>
              <td data-label="Data">
                {occurrenceDateText(item)}
                {moved !== null && (
                  <span className="occurrence-moved">{moved}</span>
                )}
              </td>
              <td data-label="Origem">
                {sourceText(item)}
                {item.counterpartyName === null
                  ? ''
                  : ` · ${item.counterpartyName}`}
              </td>
              <td data-label="Tipo">
                {item.kind === 'income' ? 'Entrada prevista' : 'Saída prevista'}
              </td>
              <td data-label="Valor">
                {formatAmount(item.amount, item.currencyCode)}
              </td>
              <td
                className={status.alert ? 'event-status-alert' : undefined}
                data-label="Situação"
              >
                <strong>{status.label}</strong> · {status.detail}
              </td>
              <td data-label="Ação">
                <div className="occurrence-actions">
                  {actionButton('realize', 'Registrar que aconteceu')}
                  {decidable ? (
                    <>
                      {actionButton('reschedule', 'Reagendar')}
                      {actionButton('discard', 'Descartar')}
                      {item.rescheduledFrom !== null && (
                        <DecisionUndo
                          disabled={acting.panel !== null}
                          idPrefix={prefix}
                          onReload={acting.reload}
                          onUndone={acting.changed}
                          target={{
                            description: item.description,
                            kind: 'reschedule',
                            occurrenceId: item.id,
                          }}
                        />
                      )}
                    </>
                  ) : (
                    <Link
                      aria-label={`Reagendar ou arquivar em Eventos futuros: ${label}`}
                      href="/previsoes/eventos"
                    >
                      Reagendar ou arquivar em Eventos futuros
                    </Link>
                  )}
                </div>
              </td>
            </tr>
            {open !== null && (
              <tr className="realization-row">
                <td colSpan={6} id={`${prefix}-panel`}>
                  {open === 'realize' ? (
                    <RealizationForm
                      label={sourceText(item)}
                      occurrenceId={item.id}
                      onCancel={() => {
                        close(item.id, 'realize');
                      }}
                      onRecorded={({ text }) => {
                        acting.changed({ text, undo: null });
                      }}
                      onReload={acting.reload}
                    />
                  ) : (
                    <DecisionPanel
                      idPrefix={`${prefix}-${open}`}
                      kind={open}
                      label={label}
                      occurrence={item}
                      onCancel={() => {
                        close(item.id, open);
                      }}
                      onDone={acting.changed}
                      onReload={acting.reload}
                    />
                  )}
                </td>
              </tr>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

/** The table around the rows, with a caption naming the list. */
export function OccurrenceTable({
  caption,
  region,
  children,
}: Readonly<{
  caption: string;
  region: string;
  children: ReactNode;
}>): ReactNode {
  return (
    <div
      aria-label={region}
      className="table-scroll"
      role="region"
      tabIndex={0}
    >
      <table className="stack-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Data</th>
            <th scope="col">Origem</th>
            <th scope="col">Tipo</th>
            <th scope="col">Valor</th>
            <th scope="col">Situação</th>
            <th scope="col">Ação</th>
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

'use client';

import {
  useEffect,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import { formatBalance } from '../accounts/account-presentation';
import {
  parseCounterparties,
  type CounterpartySummary,
} from '../entidades/counterparty-contract';
import {
  emptyLoanFilters,
  loanFilterError,
  type LoanFilterDraft,
  type LoanTotal,
} from './loan-filter-query';

function money(total: LoanTotal, amount: string): string {
  return formatBalance({
    amount,
    currencyCode: total.currencyCode,
    currencyMinorUnitScale: total.currencyMinorUnitScale,
  });
}

/** Loan totals per currency, never added across currencies. */
export function LoanTotals({
  totals,
}: Readonly<{ totals: readonly LoanTotal[] | null }>): ReactNode {
  return (
    <section aria-label="Totais de empréstimos" className="temporal-totals">
      <h2>Totais de empréstimos</h2>
      <p className="account-note">
        Somam todos os empréstimos da seleção, separados dos totais das
        movimentações. Sem filtro, a lista mostra os 200 mais recentes, e os
        totais incluem também os demais. Moedas diferentes nunca são somadas.
      </p>
      {totals === null ? (
        <p>Totais indisponíveis no momento.</p>
      ) : totals.length === 0 ? (
        <p>Sem valores na seleção.</p>
      ) : (
        <ul>
          {totals.map((total) => (
            <li
              key={`${total.currencyCode}-${String(total.currencyMinorUnitScale)}`}
            >
              <strong>{total.currencyCode}</strong>
              <span>Principal: {money(total, total.principal)}</span>
              <span>Total: {money(total, total.total)}</span>
              <span>Pago: {money(total, total.paidTotal)}</span>
              <span>Pendente: {money(total, total.pending)}</span>
              <span>Quantidade: {total.count}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const flagOptions = [
  { value: '', label: 'Indiferente' },
  { value: 'true', label: 'Sim' },
  { value: 'false', label: 'Não' },
] as const;

/** Loan filter form (US-069); applies on submit. */
export function LoanFilters({
  applied,
  onApply,
}: Readonly<{
  applied: LoanFilterDraft;
  onApply: (draft: LoanFilterDraft) => void;
}>): ReactNode {
  const [draft, setDraft] = useState<LoanFilterDraft>(applied);
  const [error, setError] = useState<string | null>(null);
  const [parties, setParties] = useState<readonly CounterpartySummary[]>([]);

  useEffect(() => {
    const abort = new AbortController();
    fetch('/api/counterparties', { cache: 'no-store', signal: abort.signal })
      .then(async (response) =>
        response.ok ? ((await response.json()) as unknown) : null,
      )
      .then((data) => {
        setParties(parseCounterparties(data) ?? []);
      })
      .catch(() => {
        if (!abort.signal.aborted) setParties([]);
      });
    return () => {
      abort.abort();
    };
  }, []);

  function update(patch: Partial<LoanFilterDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function submit(event: SyntheticEvent<HTMLFormElement, SubmitEvent>): void {
    event.preventDefault();
    const invalid = loanFilterError(draft);
    setError(invalid);
    if (invalid === null) onApply(draft);
  }

  return (
    <details className="card-purchase-search">
      <summary>Filtrar empréstimos</summary>
      <form
        aria-label="Filtrar empréstimos"
        className="journal-filters"
        onSubmit={submit}
      >
        <div className="journal-row">
          <label htmlFor="loan-filter-status">Situação</label>
          <select
            id="loan-filter-status"
            onChange={(event) => {
              update({
                status: event.target.value as LoanFilterDraft['status'],
              });
            }}
            value={draft.status}
          >
            <option value="">Todas</option>
            <option value="active">Em aberto</option>
            <option value="settled">Quitado</option>
            <option value="renegotiated">Renegociado</option>
          </select>
          <label htmlFor="loan-filter-direction">Direção</label>
          <select
            id="loan-filter-direction"
            onChange={(event) => {
              update({
                direction: event.target.value as LoanFilterDraft['direction'],
              });
            }}
            value={draft.direction}
          >
            <option value="">A pagar e a receber</option>
            <option value="payable">A pagar</option>
            <option value="receivable">A receber</option>
          </select>
          <label htmlFor="loan-filter-counterparty">Entidade</label>
          <select
            id="loan-filter-counterparty"
            onChange={(event) => {
              update({ counterpartyId: event.target.value });
            }}
            value={draft.counterpartyId}
          >
            <option value="">Todas</option>
            {parties.map((party) => (
              <option key={party.id} value={party.id}>
                {party.name}
              </option>
            ))}
          </select>
        </div>
        <div className="journal-row">
          <label htmlFor="loan-filter-from">Contratados de</label>
          <input
            id="loan-filter-from"
            onChange={(event) => {
              update({ contractedFrom: event.target.value });
            }}
            type="date"
            value={draft.contractedFrom}
          />
          <label htmlFor="loan-filter-to">até (inclusive)</label>
          <input
            id="loan-filter-to"
            onChange={(event) => {
              update({ contractedThrough: event.target.value });
            }}
            type="date"
            value={draft.contractedThrough}
          />
        </div>
        <div className="journal-row">
          <label htmlFor="loan-filter-installment">Parcelado</label>
          <select
            id="loan-filter-installment"
            onChange={(event) => {
              update({
                installment: event.target
                  .value as LoanFilterDraft['installment'],
              });
            }}
            value={draft.installment}
          >
            {flagOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <label htmlFor="loan-filter-payment">Pagamento declarado</label>
          <select
            id="loan-filter-payment"
            onChange={(event) => {
              update({
                paymentDeclared: event.target
                  .value as LoanFilterDraft['paymentDeclared'],
              });
            }}
            value={draft.paymentDeclared}
          >
            {flagOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        {error !== null && (
          <p className="form-message error" role="alert">
            {error}
          </p>
        )}
        <div className="journal-row">
          <button type="submit">Aplicar filtros</button>
          <button
            onClick={() => {
              setDraft(emptyLoanFilters);
              setError(null);
              onApply(emptyLoanFilters);
            }}
            type="button"
          >
            Limpar filtros
          </button>
        </div>
      </form>
    </details>
  );
}

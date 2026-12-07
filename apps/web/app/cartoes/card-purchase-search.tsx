'use client';

import { useRef, useState, type ReactNode, type SyntheticEvent } from 'react';

import { formatBalance } from '../accounts/account-presentation';
import { formatCivilDate, type Card } from './card-presentation';
import type { Purchase } from './card-purchases';
import {
  emptyPurchaseFilters,
  isPurchaseTotals,
  isRecord,
  purchaseFilterError,
  purchaseFilterQuery,
  type PurchaseFilterDraft,
  type PurchaseTotal,
} from './purchase-filters';

function isPurchases(value: unknown): value is readonly Purchase[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.amount === 'string' &&
        typeof item.cycleClosesOn === 'string',
    )
  );
}

type Result =
  | Readonly<{ kind: 'idle' | 'loading' | 'failed' | 'invalid' }>
  | Readonly<{
      kind: 'ready';
      purchases: readonly Purchase[];
      totals: readonly PurchaseTotal[];
    }>;

const flagOptions = [
  { value: '', label: 'Indiferente' },
  { value: 'true', label: 'Sim' },
  { value: 'false', label: 'Não' },
] as const;

/**
 * Filtered card purchases (US-069) with card totals per currency read from
 * the API over the whole selection, apart from the journal totals.
 */
export function CardPurchaseSearch({
  card,
}: Readonly<{ card: Card }>): ReactNode {
  const [draft, setDraft] = useState<PurchaseFilterDraft>(emptyPurchaseFilters);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result>({ kind: 'idle' });
  const controller = useRef<AbortController | null>(null);
  const prefix = `card-${card.id}-filter`;

  function update(patch: Partial<PurchaseFilterDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  async function search(
    event: SyntheticEvent<HTMLFormElement, SubmitEvent>,
  ): Promise<void> {
    event.preventDefault();
    const invalid = purchaseFilterError(draft);
    setError(invalid);
    if (invalid !== null) return;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setResult({ kind: 'loading' });
    const query = purchaseFilterQuery(draft);
    const suffix = query === '' ? '' : `?${query}`;
    try {
      const [list, totals] = await Promise.all([
        fetch(`/api/cards/${card.id}/purchases${suffix}`, {
          cache: 'no-store',
          signal: abort.signal,
        }),
        fetch(`/api/cards/${card.id}/purchases/totals${suffix}`, {
          cache: 'no-store',
          signal: abort.signal,
        }),
      ]);
      if (controller.current !== abort) return;
      if (list.status === 400 || totals.status === 400) {
        setResult({ kind: 'invalid' });
        return;
      }
      const purchases: unknown = list.ok ? await list.json() : null;
      const sums: unknown = totals.ok ? await totals.json() : null;
      setResult(
        isPurchases(purchases) && isPurchaseTotals(sums)
          ? { kind: 'ready', purchases, totals: sums }
          : { kind: 'failed' },
      );
    } catch {
      if (!abort.signal.aborted) setResult({ kind: 'failed' });
    }
  }

  return (
    <details className="card-purchase-search">
      <summary>Filtrar compras do cartão</summary>
      <form
        aria-label={`Filtrar compras do ${card.name}`}
        className="journal-filters"
        onSubmit={(event) => void search(event)}
      >
        <div className="journal-row">
          <label htmlFor={`${prefix}-from`}>Faturas que fecham de</label>
          <input
            id={`${prefix}-from`}
            onChange={(event) => {
              update({ cycleFrom: event.target.value });
            }}
            type="date"
            value={draft.cycleFrom}
          />
          <label htmlFor={`${prefix}-to`}>até (inclusive)</label>
          <input
            id={`${prefix}-to`}
            onChange={(event) => {
              update({ cycleThrough: event.target.value });
            }}
            type="date"
            value={draft.cycleThrough}
          />
        </div>
        <div className="journal-row">
          <label htmlFor={`${prefix}-installment`}>Parcelada</label>
          <select
            id={`${prefix}-installment`}
            onChange={(event) => {
              update({
                installment: event.target
                  .value as PurchaseFilterDraft['installment'],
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
          <label htmlFor={`${prefix}-invoice`}>Fatura</label>
          <select
            id={`${prefix}-invoice`}
            onChange={(event) => {
              update({
                invoiceStatus: event.target
                  .value as PurchaseFilterDraft['invoiceStatus'],
              });
            }}
            value={draft.invoiceStatus}
          >
            <option value="">Aberta ou fechada</option>
            <option value="open">Aberta</option>
            <option value="closed">Fechada</option>
          </select>
          <label htmlFor={`${prefix}-settlement`}>Pagamento declarado</label>
          <select
            id={`${prefix}-settlement`}
            onChange={(event) => {
              update({
                settlementDeclared: event.target
                  .value as PurchaseFilterDraft['settlementDeclared'],
              });
            }}
            value={draft.settlementDeclared}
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
          <button disabled={result.kind === 'loading'} type="submit">
            {result.kind === 'loading' ? 'Consultando…' : 'Consultar compras'}
          </button>
          <button
            onClick={() => {
              setDraft(emptyPurchaseFilters);
              setError(null);
              setResult({ kind: 'idle' });
            }}
            type="button"
          >
            Limpar filtros
          </button>
        </div>
      </form>
      <div aria-live="polite" role="status">
        {result.kind === 'ready' &&
          (result.purchases.length === 0
            ? 'Nenhuma compra encontrada.'
            : `${String(result.purchases.length)} compra(s) encontrada(s).`)}
      </div>
      {result.kind === 'failed' && (
        <p role="alert">Não foi possível consultar as compras agora.</p>
      )}
      {result.kind === 'invalid' && (
        <p role="alert">Revise os filtros e tente novamente.</p>
      )}
      {result.kind === 'ready' && (
        <>
          <section
            aria-label={`Totais de cartão do ${card.name}`}
            className="temporal-totals"
          >
            <h4>Totais de cartão</h4>
            <p className="account-note">
              Somam as compras filtradas deste cartão, separados dos totais das
              movimentações. Com filtro de fatura, somam o que essas compras
              cobram nas faturas escolhidas, inclusive parcelas, como na
              composição da fatura. Moedas diferentes nunca são somadas.
            </p>
            {result.totals.length === 0 ? (
              <p>Sem valores na seleção.</p>
            ) : (
              <ul>
                {result.totals.map((total) => (
                  <li
                    key={`${total.currencyCode}-${String(total.currencyMinorUnitScale)}`}
                  >
                    <strong>{total.currencyCode}</strong>
                    <span>Compras: {formatBalance(total)}</span>
                    <span>Quantidade: {total.count}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {result.purchases.length > 0 && (
            <ul aria-label={`Compras filtradas do ${card.name}`}>
              {result.purchases.map((purchase) => (
                <li key={purchase.id}>
                  {purchase.description}:{' '}
                  {formatBalance({
                    amount: purchase.amount,
                    currencyCode: purchase.currencyCode,
                    currencyMinorUnitScale: purchase.currencyMinorUnitScale,
                  })}{' '}
                  · fatura que fecha em{' '}
                  {formatCivilDate(purchase.cycleClosesOn)}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </details>
  );
}

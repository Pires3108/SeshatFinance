import type { paths } from '@seshat/contracts';

import { addDays, isCivilDate } from '../movimentacoes/journal-filters';

export type PurchaseTotal =
  paths['/api/v1/credit-cards/{cardId}/purchases/totals']['get']['responses'][200]['content']['application/json'][number];

export type PurchaseFilterDraft = Readonly<{
  cycleFrom: string;
  /** Inclusive in the form; the API takes an exclusive `cycleTo`. */
  cycleThrough: string;
  installment: '' | 'true' | 'false';
  invoiceStatus: '' | 'open' | 'closed';
  settlementDeclared: '' | 'true' | 'false';
}>;

export const emptyPurchaseFilters: PurchaseFilterDraft = {
  cycleFrom: '',
  cycleThrough: '',
  installment: '',
  invoiceStatus: '',
  settlementDeclared: '',
};

/** Query of the card purchase filters; empty without filters. */
export function purchaseFilterQuery(draft: PurchaseFilterDraft): string {
  const params = new URLSearchParams();
  if (draft.cycleFrom !== '') params.set('cycleFrom', draft.cycleFrom);
  if (draft.cycleThrough !== '')
    params.set('cycleTo', addDays(draft.cycleThrough, 1));
  if (draft.installment !== '') params.set('installment', draft.installment);
  if (draft.invoiceStatus !== '')
    params.set('invoiceStatus', draft.invoiceStatus);
  if (draft.settlementDeclared !== '')
    params.set('settlementDeclared', draft.settlementDeclared);
  return params.toString();
}

export function purchaseFilterError(draft: PurchaseFilterDraft): string | null {
  if (
    (draft.cycleFrom !== '' && !isCivilDate(draft.cycleFrom)) ||
    (draft.cycleThrough !== '' && !isCivilDate(draft.cycleThrough))
  )
    return 'Informe datas válidas para o fechamento das faturas.';
  if (
    draft.cycleFrom !== '' &&
    draft.cycleThrough !== '' &&
    draft.cycleThrough < draft.cycleFrom
  )
    return 'A data final não pode ser anterior à inicial.';
  return null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPurchaseTotals(
  value: unknown,
): value is readonly PurchaseTotal[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.amount === 'string' &&
        /^\d+(?:\.\d+)?$/u.test(item.amount) &&
        typeof item.currencyCode === 'string' &&
        typeof item.currencyMinorUnitScale === 'number' &&
        typeof item.count === 'number',
    )
  );
}

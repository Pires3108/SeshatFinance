import type { paths } from '@seshat/contracts';

import { addDays, isCivilDate } from '../movimentacoes/journal-filters';

export type LoanTotal =
  paths['/api/v1/loans/totals']['get']['responses'][200]['content']['application/json'][number];

export type LoanFilterDraft = Readonly<{
  status: '' | 'active' | 'settled' | 'renegotiated';
  direction: '' | 'payable' | 'receivable';
  counterpartyId: string;
  contractedFrom: string;
  /** Inclusive in the form; the API takes an exclusive `contractedTo`. */
  contractedThrough: string;
  installment: '' | 'true' | 'false';
  paymentDeclared: '' | 'true' | 'false';
}>;

export const emptyLoanFilters: LoanFilterDraft = {
  status: '',
  direction: '',
  counterpartyId: '',
  contractedFrom: '',
  contractedThrough: '',
  installment: '',
  paymentDeclared: '',
};

/** Query of the loan filters (without `?`); empty without filters. */
export function loanFilterQuery(draft: LoanFilterDraft): string {
  const params = new URLSearchParams();
  if (draft.status !== '') params.set('status', draft.status);
  if (draft.direction !== '') params.set('direction', draft.direction);
  if (draft.counterpartyId !== '')
    params.set('counterpartyId', draft.counterpartyId);
  if (draft.contractedFrom !== '')
    params.set('contractedFrom', draft.contractedFrom);
  if (draft.contractedThrough !== '')
    params.set('contractedTo', addDays(draft.contractedThrough, 1));
  if (draft.installment !== '') params.set('installment', draft.installment);
  if (draft.paymentDeclared !== '')
    params.set('paymentDeclared', draft.paymentDeclared);
  return params.toString();
}

export function loanFilterError(draft: LoanFilterDraft): string | null {
  if (
    (draft.contractedFrom !== '' && !isCivilDate(draft.contractedFrom)) ||
    (draft.contractedThrough !== '' && !isCivilDate(draft.contractedThrough))
  )
    return 'Informe datas de contratação válidas.';
  if (
    draft.contractedFrom !== '' &&
    draft.contractedThrough !== '' &&
    draft.contractedThrough < draft.contractedFrom
  )
    return 'A data final não pode ser anterior à inicial.';
  return null;
}

const SIGNED = /^-?\d+(?:\.\d+)?$/u;

export function isLoanTotals(value: unknown): value is readonly LoanTotal[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      if (typeof item !== 'object' || item === null) return false;
      const total = item as Record<string, unknown>;
      return (
        typeof total.currencyCode === 'string' &&
        typeof total.currencyMinorUnitScale === 'number' &&
        typeof total.count === 'number' &&
        [total.principal, total.total, total.paidTotal, total.pending].every(
          (amount) => typeof amount === 'string' && SIGNED.test(amount),
        )
      );
    })
  );
}

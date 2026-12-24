import type { StagedRowErrorCode } from '@seshat/domain';

import { normalizeLabel } from '../table/column-mapping.js';

/** The only non-purchase title seen in the validated invoices. */
const payment = /^pagamento recebido$/u;
/**
 * Titles no validated invoice shows on a debit. They may repeat what other
 * entries already say (a total, an earlier balance, the installments of a
 * purchase), so none becomes an expense on its own.
 */
const unclearDebit =
  /^(?:(?:sub)?total|saldo|fatura|pagamento|estorno|credito|reembolso)\b|\b(?:parcela|parc|parcelamento|parcelad[ao])\b|\b\d{1,2}\s?(?:\/|\bde\b)\s?\d{1,2}\b/u;

export function isInvoicePayment(title: string | null): boolean {
  return payment.test(normalizeLabel(title ?? ''));
}

/**
 * What keeps an invoice entry from being an expense; null for a purchase or
 * its IOF, which the invoice lists as a charge of its own.
 */
export function cardEntryIssue(
  title: string | null,
  isCredit: boolean,
): StagedRowErrorCode | null {
  if (isCredit) return isInvoicePayment(title) ? 'card_payment' : 'card_credit';
  // The title of the taxed purchase comes in quotes and may say anything.
  const label = normalizeLabel((title ?? '').replace(/".*"/u, ''));
  return unclearDebit.test(label) ? 'card_entry_unclear' : null;
}

/**
 * The template relies on one convention: charges in one direction, payments
 * in the other. A payment printed as a charge, or mostly credits, means that
 * the bank changed it.
 */
export function keepsCardConvention(
  entries: readonly Readonly<{ title: string | null; isCredit: boolean }>[],
): boolean {
  const others = entries.filter(({ title }) => !isInvoicePayment(title));
  const credits = others.filter(({ isCredit }) => isCredit).length;
  return (
    entries.every(
      ({ isCredit, title }) => isCredit || !isInvoicePayment(title),
    ) && credits * 2 <= others.length
  );
}

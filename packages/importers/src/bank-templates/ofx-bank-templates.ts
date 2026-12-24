import type { RawStatementRow } from '@seshat/domain';

import { child, childValue, type OfxElement } from '../ofx/ofx-document.js';
import {
  foundEvidence,
  withIssue,
  type TemplateDetection,
} from './bank-template.js';
import { cardEntryIssue, keepsCardConvention } from './nubank-card-entries.js';

/** `NU PAGAMENTOS S.A.` and the like, as the institution signs the file. */
const nubankName = /^nu\s\S.*\ss\.?\s?a\.?$/iu;

function find(root: OfxElement, path: readonly string[]): OfxElement | null {
  return path.reduce<OfxElement | null>(
    (element, name) => (element === null ? null : child(element, name)),
    root,
  );
}

/** Nubank files: an account or a card invoice, never both at once. */
export function detectOfxTemplate(
  root: OfxElement,
  rows: readonly RawStatementRow[],
): TemplateDetection | null {
  const institution = find(root, ['SIGNONMSGSRSV1', 'SONRS', 'FI']);
  const name =
    institution === null ? null : childValue(institution, 'ORG')?.trim();
  if (!nubankName.test(name ?? '')) return null;
  const isCard = child(root, 'CREDITCARDMSGSRSV1') !== null;
  const single = isCard !== (child(root, 'BANKMSGSRSV1') !== null);
  const values =
    rows.every(({ currency }) => currency === 'BRL') &&
    (!isCard ||
      keepsCardConvention(
        rows.map(({ amount, description }) => ({
          isCredit: amount?.startsWith('-') === false,
          title: description,
        })),
      ));
  return {
    confidence: 'high',
    evidence: foundEvidence({
      institution_name: true,
      statement_type: single,
      value_format: values,
    }),
    known: single && values,
    template: isCard ? 'nubank-card' : 'nubank-account',
    version: 1,
  };
}

/** The account rows are already right; an invoice also holds credits. */
export function readOfxTemplate(
  detection: TemplateDetection,
  rows: readonly RawStatementRow[],
): readonly RawStatementRow[] {
  if (detection.template !== 'nubank-card') return rows;
  return rows.map((row) =>
    row.amount === null
      ? row
      : withIssue(
          row,
          cardEntryIssue(row.description, !row.amount.startsWith('-')),
        ),
  );
}

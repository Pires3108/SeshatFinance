import {
  allowQuery,
  CIVIL_DATE,
  enumPattern,
  FLAG,
  UUID,
  type QueryRule,
} from '../../../lib/query-allow-list';

/** Loan filters (ADR-049); one value each. */
const rules: Readonly<Record<string, QueryRule>> = {
  status: { pattern: enumPattern(['active', 'settled', 'renegotiated']) },
  direction: { pattern: enumPattern(['payable', 'receivable']) },
  counterpartyId: { pattern: UUID },
  contractedFrom: { pattern: CIVIL_DATE },
  contractedTo: { pattern: CIVIL_DATE },
  installment: { pattern: FLAG },
  paymentDeclared: { pattern: FLAG },
};

/** `?query` to forward (empty without filters), or null when refused. */
export function loanQuery(request: Request): string | null {
  const query = allowQuery(new URL(request.url).searchParams, rules);
  if (query === null) return null;
  return query === '' ? '' : `?${query}`;
}

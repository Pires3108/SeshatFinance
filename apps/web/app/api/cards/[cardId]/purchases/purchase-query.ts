import {
  allowQuery,
  CIVIL_DATE,
  enumPattern,
  FLAG,
  type QueryRule,
} from '../../../../../lib/query-allow-list';

/** Card purchase filters (ADR-049): the cycle, installment and settlement. */
const rules: Readonly<Record<string, QueryRule>> = {
  cycleClosesOn: { pattern: CIVIL_DATE },
  cycleFrom: { pattern: CIVIL_DATE },
  cycleTo: { pattern: CIVIL_DATE },
  installment: { pattern: FLAG },
  invoiceStatus: { pattern: enumPattern(['open', 'closed']) },
  settlementDeclared: { pattern: FLAG },
};

/** `?query` to forward (empty without filters), or null when refused. */
export function purchaseQuery(request: Request): string | null {
  const query = allowQuery(new URL(request.url).searchParams, rules);
  if (query === null) return null;
  return query === '' ? '' : `?${query}`;
}

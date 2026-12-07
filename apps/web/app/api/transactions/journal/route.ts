import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../lib/forward-to-api';
import {
  allowQuery,
  CIVIL_DATE,
  enumPattern,
  FLAG,
  UUID,
  type QueryRule,
} from '../../../../lib/query-allow-list';

const ids: QueryRule = { pattern: UUID, maxRepeat: 50 };

/** The forwarded keys of the combinable journal (ADR-049); nothing else. */
const rules: Readonly<Record<string, QueryRule>> = {
  from: { pattern: CIVIL_DATE, required: true },
  to: { pattern: CIVIL_DATE, required: true },
  accountId: ids,
  categoryId: ids,
  counterpartyId: ids,
  costCenterId: ids,
  tagId: ids,
  kind: { pattern: enumPattern(['income', 'expense']) },
  debt: { pattern: FLAG },
  installment: { pattern: FLAG },
  subscription: { pattern: FLAG },
  lifecycle: { pattern: enumPattern(['active', 'archived', 'trashed']) },
  sort: { pattern: enumPattern(['date', 'amount']) },
  direction: { pattern: enumPattern(['asc', 'desc']) },
  limit: { pattern: /^(?:[1-9]\d?|1\d\d|200)$/u },
  /** Opaque keyset cursor: URL-safe characters only, bounded. */
  cursor: { pattern: /^[A-Za-z0-9~:.-]{1,1100}$/u },
};

/** Owned journal page with per-currency totals over the whole selection. */
export function GET(request: Request): Promise<NextResponse> {
  const query = allowQuery(new URL(request.url).searchParams, rules);
  if (query === null) return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(request, `/api/v1/transactions/journal?${query}`, 'GET');
}

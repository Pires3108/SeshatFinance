import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../lib/forward-to-api';
import {
  allowQuery,
  CIVIL_DATE,
  enumPattern,
  UUID,
  type QueryRule,
} from '../../../../lib/query-allow-list';

const ids: QueryRule = { pattern: UUID, maxRepeat: 50 };

/** The forwarded keys of the wealth series (ADR-050); nothing else. */
const rules: Readonly<Record<string, QueryRule>> = {
  granularity: { pattern: enumPattern(['month', 'year']), required: true },
  from: { pattern: CIVIL_DATE, required: true },
  to: { pattern: CIVIL_DATE, required: true },
  accountId: ids,
  categoryId: ids,
};

/** Owned monthly or yearly series, one per currency (US-067, RF-066). */
export function GET(request: Request): Promise<NextResponse> {
  const query = allowQuery(new URL(request.url).searchParams, rules);
  if (query === null) return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(request, `/api/v1/wealth/series?${query}`, 'GET');
}

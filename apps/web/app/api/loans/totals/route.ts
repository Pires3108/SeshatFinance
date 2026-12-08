import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../lib/forward-to-api';
import { loanQuery } from '../loan-query';

/** Per-currency loan totals over the filtered loans, apart from the journal. */
export function GET(request: Request): Promise<NextResponse> {
  const query = loanQuery(request);
  if (query === null) return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(request, `/api/v1/loans/totals${query}`, 'GET');
}

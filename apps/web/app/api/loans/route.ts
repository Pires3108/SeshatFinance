import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';
import { loanQuery } from './loan-query';

export function GET(request: Request): Promise<NextResponse> {
  const query = loanQuery(request);
  if (query === null) return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(request, `/api/v1/loans${query}`, 'GET');
}

export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/loans', 'POST', { idempotent: true });
}

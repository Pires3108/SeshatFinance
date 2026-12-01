import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';

const lifecycles = new Set(['active', 'ended', 'trashed']);

/** Without a filter the API leaves trashed rules out. */
export function GET(request: Request): Promise<NextResponse> {
  const lifecycle = new URL(request.url).searchParams.get('lifecycle');
  if (lifecycle !== null && !lifecycles.has(lifecycle))
    return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(
    request,
    lifecycle === null
      ? '/api/v1/recurrences'
      : `/api/v1/recurrences?lifecycle=${lifecycle}`,
    'GET',
  );
}

export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/recurrences', 'POST', {
    idempotent: true,
  });
}

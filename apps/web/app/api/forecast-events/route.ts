import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';

const lifecycles = new Set(['active', 'archived', 'trashed', 'realized']);

/**
 * Without a filter the API lists the active events; `realized` lists those
 * the holder recorded as happened (US-062).
 */
export function GET(request: Request): Promise<NextResponse> {
  const lifecycle = new URL(request.url).searchParams.get('lifecycle');
  if (lifecycle !== null && !lifecycles.has(lifecycle))
    return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(
    request,
    lifecycle === null
      ? '/api/v1/forecast-events'
      : `/api/v1/forecast-events?lifecycle=${lifecycle}`,
    'GET',
  );
}

export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/forecast-events', 'POST', {
    idempotent: true,
  });
}

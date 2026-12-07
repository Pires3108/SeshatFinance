import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';

/**
 * Read-only list of the owner's counterparties. Without a query the API lists
 * the ordinary ones; `?status=eliminated` (the only filter forwarded) lists
 * the trash.
 */
export function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const status = params.get('status');
  if (
    [...params.keys()].some((key) => key !== 'status') ||
    params.getAll('status').length > 1 ||
    (status !== null && status !== 'eliminated')
  )
    return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(
    request,
    status === null
      ? '/api/v1/counterparties'
      : '/api/v1/counterparties?status=eliminated',
    'GET',
  );
}

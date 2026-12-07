import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';

/** Read-only list of the owner's tags; no query is forwarded. */
export function GET(request: Request): Promise<NextResponse> {
  if (new URL(request.url).search !== '')
    return Promise.resolve(errorResponse('invalid_input'));
  return forwardToApi(request, '/api/v1/tags', 'GET');
}

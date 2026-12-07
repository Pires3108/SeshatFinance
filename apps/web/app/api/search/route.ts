import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../lib/forward-to-api';

/**
 * Global search (ADR-048): the term travels only in the request body, so it
 * stays out of URLs, navigation history and access logs.
 */
export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/search', 'POST');
}

import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../../lib/forward-to-api';

/**
 * Preview of an unsaved rule: the API computes the dates and writes nothing,
 * so no Idempotency-Key is forwarded.
 */
export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/recurrences/preview', 'POST');
}

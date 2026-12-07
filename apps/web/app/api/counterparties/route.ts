import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../lib/forward-to-api';

/** Read-only list of the owner's counterparties. */
export function GET(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/counterparties', 'GET');
}

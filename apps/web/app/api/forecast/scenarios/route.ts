import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../../lib/forward-to-api';

const path = '/api/v1/forecast/scenarios';

export function GET(request: Request): Promise<NextResponse> {
  return forwardToApi(request, path, 'GET');
}

export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, path, 'POST', { idempotent: true });
}

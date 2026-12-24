import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../lib/forward-to-api';

const path = '/api/v1/notification-preferences';

export function GET(request: Request): Promise<NextResponse> {
  return forwardToApi(request, path, 'GET');
}

export function PUT(request: Request): Promise<NextResponse> {
  return forwardToApi(request, path, 'PUT', { ifMatch: true });
}

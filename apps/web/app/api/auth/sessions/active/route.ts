import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../../../lib/forward-to-api';

/** The active sessions of the user: device families and times only. */
export function GET(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/auth/sessions/active', 'GET');
}

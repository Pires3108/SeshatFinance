import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../lib/forward-to-api';
import { exportRequestCodes } from './codes';

/** The holder's recent exports. 404 means exports are off on the server. */
export function GET(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/exports', 'GET');
}

/** Requests an export, generated in the background. */
export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/exports', 'POST', {
    idempotent: true,
    publicCodes: exportRequestCodes,
  });
}

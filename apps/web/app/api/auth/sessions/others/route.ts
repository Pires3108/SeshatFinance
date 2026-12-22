import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../../lib/forward-to-api';
import { isForeignOrigin } from '../session-proxy';

export async function DELETE(request: Request): Promise<NextResponse> {
  if (isForeignOrigin(request)) return errorResponse('forbidden');
  return forwardToApi(request, '/api/v1/auth/sessions/others', 'DELETE');
}

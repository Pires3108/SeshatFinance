import type { NextResponse } from 'next/server';

import { errorResponse, isUuid } from '../../../../../lib/forward-to-api';
import { forwardClosure } from '../session-proxy';

type Context = Readonly<{ params: Promise<{ sessionId: string }> }>;

/** Closes one session; the API expires the cookie when it is the current. */
export async function DELETE(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { sessionId } = await context.params;
  if (!isUuid(sessionId)) return errorResponse('not_found');
  return forwardClosure(request, `/${sessionId}`, 'when-current');
}

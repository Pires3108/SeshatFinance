import type { NextResponse } from 'next/server';

import { forwardClosure } from '../session-proxy';

/** Closes every session, including the current one. */
export function DELETE(request: Request): Promise<NextResponse> {
  return forwardClosure(request, '/all', 'always');
}

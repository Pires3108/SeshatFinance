import type { NextResponse } from 'next/server';

import { forwardOccurrencePage } from '../page-query';

/** Optional recurrence occurrences 48 h or more past due, paginated. */
export function GET(request: Request): Promise<NextResponse> {
  return forwardOccurrencePage(request, 'archived');
}

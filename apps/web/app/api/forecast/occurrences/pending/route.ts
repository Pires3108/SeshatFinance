import type { NextResponse } from 'next/server';

import { forwardOccurrencePage } from '../page-query';

/** Overdue occurrences still pending ("Vencida"), paginated. */
export function GET(request: Request): Promise<NextResponse> {
  return forwardOccurrencePage(request, 'pending');
}

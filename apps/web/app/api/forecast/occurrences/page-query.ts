import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../lib/forward-to-api';

/** The opaque cursor of the API: URL-safe characters only, bounded. */
const CURSOR = /^[A-Za-z0-9._~=-]{1,512}$/u;
const LIMIT = /^(?:[1-9]\d?|100)$/u;

const pageErrorCodes = [
  'FORECAST_TOO_MANY_RULES',
  'FORECAST_WINDOW_TOO_LARGE',
] as const;

/**
 * One page of pending or archived occurrences (US-063). Only `cursor` and
 * `limit` (1 to 100) are forwarded; anything else never reaches the API.
 */
export function forwardOccurrencePage(
  request: Request,
  list: 'pending' | 'archived',
): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    const valid =
      (key === 'cursor' && CURSOR.test(value)) ||
      (key === 'limit' && LIMIT.test(value));
    if (!valid || query.has(key))
      return Promise.resolve(errorResponse('invalid_input'));
    query.set(key, value);
  }
  const search = query.toString();
  const path = `/api/v1/forecast/occurrences/${list}`;
  return forwardToApi(
    request,
    search === '' ? path : `${path}?${search}`,
    'GET',
    {
      publicCodes: pageErrorCodes,
    },
  );
}

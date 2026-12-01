import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../lib/forward-to-api';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const allowed = new Set(['from', 'to']);

const forecastErrorCodes = [
  'UNPROCESSABLE_REQUEST',
  'FORECAST_WINDOW_TOO_LARGE',
  'FORECAST_TOO_MANY_RULES',
] as const;

/** Projected occurrences in [from, to); only `from` and `to` are forwarded. */
export function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (!allowed.has(key) || query.has(key) || !DATE.test(value))
      return Promise.resolve(errorResponse('invalid_input'));
    query.set(key, value);
  }
  const search = query.toString();
  return forwardToApi(
    request,
    search === ''
      ? '/api/v1/forecast/occurrences'
      : `/api/v1/forecast/occurrences?${search}`,
    'GET',
    { publicCodes: forecastErrorCodes },
  );
}

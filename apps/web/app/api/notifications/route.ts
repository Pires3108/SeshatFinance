import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';
import { allowQuery } from '../../../lib/query-allow-list';

const rules = {
  /** Opaque cursor of the API: URL-safe characters only, bounded. */
  cursor: { pattern: /^[A-Za-z0-9:._~=-]{1,100}$/u },
  limit: { pattern: /^(?:[1-9]\d?|100)$/u },
  /** Omitted for the whole list; the API knows no other value. */
  unread: { pattern: /^true$/u },
} as const;

/** One page of the user's own notifications. Listing marks nothing as read. */
export async function GET(request: Request): Promise<NextResponse> {
  const query = allowQuery(new URL(request.url).searchParams, rules);
  if (query === null) return errorResponse('invalid_input');
  const path = '/api/v1/notifications';
  return forwardToApi(request, query === '' ? path : `${path}?${query}`, 'GET');
}

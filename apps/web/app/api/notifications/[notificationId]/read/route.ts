import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ notificationId: string }> }>;

/**
 * Marking as read carries no data. The shared proxy only accepts a JSON body,
 * so an empty object is sent and whatever the browser sent is dropped.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { notificationId } = await context.params;
  if (!isUuid(notificationId)) return errorResponse('not_found');
  return forwardToApi(
    new Request(request.url, {
      body: '{}',
      headers: { cookie: request.headers.get('cookie') ?? '' },
      method: 'POST',
    }),
    `/api/v1/notifications/${notificationId}/read`,
    'POST',
  );
}

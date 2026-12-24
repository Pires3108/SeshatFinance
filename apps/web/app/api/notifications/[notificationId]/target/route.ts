import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ notificationId: string }> }>;

/** The API authorizes the linked record again on every call. */
export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { notificationId } = await context.params;
  if (!isUuid(notificationId)) return errorResponse('not_found');
  return forwardToApi(
    request,
    `/api/v1/notifications/${notificationId}/target`,
    'GET',
  );
}

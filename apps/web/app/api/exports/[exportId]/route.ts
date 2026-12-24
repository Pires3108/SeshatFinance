import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ exportId: string }> }>;

/** Deletes an export and its file, in any state. */
export async function DELETE(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { exportId } = await context.params;
  if (!isUuid(exportId)) return errorResponse('invalid_input');
  return forwardToApi(request, `/api/v1/exports/${exportId}`, 'DELETE');
}

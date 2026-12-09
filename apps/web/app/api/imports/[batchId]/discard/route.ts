import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ batchId: string }> }>;

/** Discards an unconfirmed batch and its staged rows. */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId } = await context.params;
  if (!isUuid(batchId)) return errorResponse('invalid_input');
  return forwardToApi(request, `/api/v1/imports/${batchId}/discard`, 'POST');
}

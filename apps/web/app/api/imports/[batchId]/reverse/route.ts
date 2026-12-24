import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';
import { importReversalCodes } from '../../codes';

type Context = Readonly<{ params: Promise<{ batchId: string }> }>;

/**
 * Reverses a confirmed batch: the API withdraws all its entries, or none.
 * Requires a UUID v4 Idempotency-Key, forwarded as is.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId } = await context.params;
  if (!isUuid(batchId)) return errorResponse('invalid_input');
  return forwardToApi(request, `/api/v1/imports/${batchId}/reverse`, 'POST', {
    idempotent: true,
    publicCodes: importReversalCodes,
  });
}

import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';
import { importConfirmCodes } from '../../codes';

type Context = Readonly<{ params: Promise<{ batchId: string }> }>;

/**
 * Confirms a reviewed batch: the API records its included valid rows, all or
 * nothing. Requires a UUID v4 Idempotency-Key, forwarded as is.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId } = await context.params;
  if (!isUuid(batchId)) return errorResponse('invalid_input');
  return forwardToApi(request, `/api/v1/imports/${batchId}/confirm`, 'POST', {
    idempotent: true,
    publicCodes: importConfirmCodes,
  });
}

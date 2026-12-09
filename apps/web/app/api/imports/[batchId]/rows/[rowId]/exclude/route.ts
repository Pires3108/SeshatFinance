import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../../../lib/forward-to-api';
import { importReviewCodes } from '../../../../codes';

type Context = Readonly<{
  params: Promise<{ batchId: string; rowId: string }>;
}>;

/** Excludes a staged row from the confirmation. */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId, rowId } = await context.params;
  if (!isUuid(batchId) || !isUuid(rowId)) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/imports/${batchId}/rows/${rowId}/exclude`,
    'POST',
    { publicCodes: importReviewCodes },
  );
}

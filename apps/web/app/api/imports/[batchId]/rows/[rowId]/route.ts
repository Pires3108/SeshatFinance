import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../../lib/forward-to-api';
import { importReviewCodes } from '../../../codes';

type Context = Readonly<{
  params: Promise<{ batchId: string; rowId: string }>;
}>;

/** Edits a staged row; the API revalidates it and never posts an entry. */
export async function PUT(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId, rowId } = await context.params;
  if (!isUuid(batchId) || !isUuid(rowId)) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/imports/${batchId}/rows/${rowId}`,
    'PUT',
    { publicCodes: importReviewCodes },
  );
}

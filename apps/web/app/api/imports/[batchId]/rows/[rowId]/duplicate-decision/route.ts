import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../../../lib/forward-to-api';
import { importDuplicateDecisionCodes } from '../../../../codes';

type Context = Readonly<{
  params: Promise<{ batchId: string; rowId: string }>;
}>;

/**
 * Records the holder's decision on a staged row's duplicate suspicion
 * (US-075). It never changes the compared entry and posts nothing.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId, rowId } = await context.params;
  if (!isUuid(batchId) || !isUuid(rowId)) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/imports/${batchId}/rows/${rowId}/duplicate-decision`,
    'POST',
    { publicCodes: importDuplicateDecisionCodes },
  );
}

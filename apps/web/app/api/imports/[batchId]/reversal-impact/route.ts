import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';
import { importReversalCodes } from '../../codes';

type Context = Readonly<{ params: Promise<{ batchId: string }> }>;

/** What reversing a confirmed batch would withdraw and what prevents it. */
export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId } = await context.params;
  if (!isUuid(batchId)) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/imports/${batchId}/reversal-impact`,
    'GET',
    { publicCodes: importReversalCodes },
  );
}

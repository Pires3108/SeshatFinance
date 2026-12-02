import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../lib/forward-to-api';
import { isOccurrenceId, realizationPublicCodes } from '../occurrence-id';

type Context = Readonly<{ params: Promise<{ occurrenceId: string }> }>;

/** One occurrence with its realization, to prefill "Registrar que aconteceu". */
export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  return forwardToApi(
    request,
    `/api/v1/forecast-occurrences/${encodeURIComponent(occurrenceId)}`,
    'GET',
    { publicCodes: realizationPublicCodes },
  );
}

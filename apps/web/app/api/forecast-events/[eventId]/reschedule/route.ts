import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';

/** A realized event changes only through its occurrence (US-062). */
const realizedCodes = ['FORECAST_OCCURRENCE_ALREADY_RESOLVED'] as const;

type Context = Readonly<{ params: Promise<{ eventId: string }> }>;

export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { eventId } = await context.params;
  if (!isUuid(eventId)) return errorResponse('not_found');
  return forwardToApi(
    request,
    `/api/v1/forecast-events/${eventId}/reschedule`,
    'POST',
    { ifMatch: true, publicCodes: realizedCodes },
  );
}

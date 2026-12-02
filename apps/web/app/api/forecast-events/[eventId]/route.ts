import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../lib/forward-to-api';

/** A realized event changes only through its occurrence (US-062). */
const realizedCodes = ['FORECAST_OCCURRENCE_ALREADY_RESOLVED'] as const;

type Context = Readonly<{ params: Promise<{ eventId: string }> }>;

export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { eventId } = await context.params;
  if (!isUuid(eventId)) return errorResponse('not_found');
  return forwardToApi(request, `/api/v1/forecast-events/${eventId}`, 'GET');
}

/** Terms only; the due date changes through /reschedule. */
export async function PATCH(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { eventId } = await context.params;
  if (!isUuid(eventId)) return errorResponse('not_found');
  return forwardToApi(request, `/api/v1/forecast-events/${eventId}`, 'PATCH', {
    ifMatch: true,
    publicCodes: realizedCodes,
  });
}

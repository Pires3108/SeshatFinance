import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../../lib/forward-to-api';
import { decisionPublicCodes, isOccurrenceId } from '../../occurrence-id';

type Context = Readonly<{ params: Promise<{ occurrenceId: string }> }>;

function path(occurrenceId: string): string {
  return `/api/v1/forecast-occurrences/${encodeURIComponent(occurrenceId)}/reschedule`;
}

/**
 * Moves a recurrence occurrence to `{ "on": "YYYY-MM-DD" }` (same id, still
 * expected). No entry is written and no balance changes. Requires a UUID v4
 * Idempotency-Key.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  return forwardToApi(request, path(occurrenceId), 'POST', {
    idempotent: true,
    publicCodes: decisionPublicCodes,
  });
}

/** Undoes the reschedule; If-Match carries the decision version. */
export async function DELETE(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  return forwardToApi(request, path(occurrenceId), 'DELETE', {
    ifMatch: true,
    publicCodes: decisionPublicCodes,
  });
}

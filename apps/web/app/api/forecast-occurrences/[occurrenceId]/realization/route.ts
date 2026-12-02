import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../../lib/forward-to-api';
import { isOccurrenceId, realizationPublicCodes } from '../../occurrence-id';

type Context = Readonly<{ params: Promise<{ occurrenceId: string }> }>;

function path(occurrenceId: string): string {
  return `/api/v1/forecast-occurrences/${encodeURIComponent(occurrenceId)}/realization`;
}

/**
 * Records that the occurrence happened outside the app (record-only: the
 * Seshat never pays or receives). Requires a UUID v4 Idempotency-Key.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  return forwardToApi(request, path(occurrenceId), 'POST', {
    idempotent: true,
    publicCodes: realizationPublicCodes,
  });
}

/** Undoes the record; If-Match carries the realization version. */
export async function DELETE(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  return forwardToApi(request, path(occurrenceId), 'DELETE', {
    ifMatch: true,
    publicCodes: realizationPublicCodes,
  });
}
